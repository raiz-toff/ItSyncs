/**
 * Commits of one large push in a group (group commit).
 *
 * The machine decides and commits the operations of a push one by one, as before, and knows nothing
 * of this. What changes is when the disk is asked to flush. While the write lane works on a push or
 * a set of offers of at least `GROUP_MIN_ITEMS` items:
 *
 * - each commit is written and not flushed (`Durability` "grouped" of the store);
 * - what was last served is remembered here and not yet written;
 * - a hint for a live connection is kept here, the newest for each connection;
 * - a change of the plain files is answered `waiting`, which the machine knows as "not now, the
 *   retry timer comes back to it", and is kept here for later.
 *
 * Before anything leaves the server (an answer, a hint, an alert, in any lane) comes the barrier:
 * the journal is flushed once for all those commits, then the served state is written, then the
 * kept hints go out. So nobody outside ever learns of a commit that a power cut could still take
 * back, and the evidence of what was served is never ahead of the journal.
 *
 * The plain files are then written while the write lane rests, one change at a time, each exactly
 * as the store writes it for the machine. A change that fails or must wait is left to the machine's
 * retry timer, which the `waiting` answer has already asked for, and which alerts the owner as before.
 * A kill at any moment leaves the changes pending in the journal, and the next start applies them.
 *
 * A kill inside a group keeps the commits made so far and nothing of the rest; a power cut keeps
 * the commits up to some moment and nothing after. In both cases no answer left, so the device
 * sends the push again with the same operation IDs: the committed ones are answered from their
 * records and the others are decided then.
 *
 * A smaller request is handled exactly as it always was: every commit flushed as it is made.
 */
import type {
  CommitTransaction,
  OutboundMessage,
  PlainFileResult,
  PlainFileStep,
  RestoreEvidencePort,
  ServedState,
  ServerInput,
  ServerStore,
} from "@obsidockd/server-core";
import type { Delivered, DriverPorts } from "./driver.js";

/** Operations of a push, or offers, from which their commits are grouped. */
export const GROUP_MIN_ITEMS = 16;
/** Past this many kept changes of plain files, the next ones are written at once again. */
export const KEPT_PLAIN_LIMIT = 100_000;

/** The store's part in a group. `SqliteServerStore` has it. */
export interface GroupingStore {
  commit(
    transaction: CommitTransaction,
    durability: "flushed" | "grouped",
  ): ReturnType<ServerStore["commit"]>;
  readonly unflushed: boolean;
  flush(): void;
  applyPlainFile(step: PlainFileStep): PlainFileResult;
}

export interface GroupCommitOptions {
  readonly store: GroupingStore;
  readonly evidence: Pick<RestoreEvidencePort, "recordServed">;
  /** Delivers an answer or a hint, as the driver's `send` does without a group. */
  readonly deliver: (message: Delivered) => void;
  /** Asks the driver for idle work. */
  readonly wake: () => void;
  /** Told how many commits one flush covered, for the log. */
  readonly onGroup?: (commits: number) => void;
}

type Hint = Extract<Delivered, { readonly to: "live-update" }>;

/** How many items a request names, read as the edge left it: an encoded push or a set of offers. */
export function itemsOf(input: ServerInput): number {
  if (input.kind !== "request") return 0;
  const body = input.body as { kind?: unknown; operations?: unknown; offers?: unknown } | null;
  if (typeof body !== "object" || body === null) return 0;
  if (body.kind === "push" && Array.isArray(body.operations)) return body.operations.length;
  if (body.kind === "offer" && Array.isArray(body.offers)) return body.offers.length;
  return 0;
}

export class GroupCommit {
  readonly #options: GroupCommitOptions;
  /** True while the write lane works on a request whose commits are grouped. */
  #grouping = false;
  /** The connection that request's one answer goes to. */
  #answerTo: string | null = null;
  #commits = 0;
  readonly #served = new Map<string, ServedState>();
  readonly #hints = new Map<string, Hint>();
  #plain: PlainFileStep[] = [];
  /** The kept changes, by name, so the machine's own retry leaves them to the idle work. */
  readonly #kept = new Set<string>();

  constructor(options: GroupCommitOptions) {
    this.#options = options;
  }

  /** The driver's `onLaneInput`. */
  laneInput(input: ServerInput): void {
    // The answer of a grouped request ends its group. This is for a request that got none.
    if (this.#grouping) this.barrier();
    this.#grouping = itemsOf(input) >= GROUP_MIN_ITEMS;
    this.#answerTo = this.#grouping && input.kind === "request" ? input.connection : null;
  }

  /** How many changes of plain files wait to be written. */
  get plainWaiting(): number {
    return this.#plain.length;
  }

  /** The ports the driver uses: the given ones, with the group between them and the machine. */
  ports(base: DriverPorts): DriverPorts {
    const { store } = this.#options;
    const first = <A extends unknown[], R>(call: (...args: A) => R): ((...args: A) => R) => {
      return (...args) => {
        this.barrier();
        return call(...args);
      };
    };
    return {
      ...base,
      store: {
        loadBoot: () => base.store.loadBoot(),
        readRequestFacts: (query) => base.store.readRequestFacts(query),
        readOpFacts: (query) => base.store.readOpFacts(query),
        readPage: (query) => base.store.readPage(query),
        readManifest: (query) => base.store.readManifest(query),
        readStateAt: (query) => base.store.readStateAt(query),
        readDeviceStates: (vault) => base.store.readDeviceStates(vault),
        readPending: (vault) => base.store.readPending(vault),
        readContent: (range) => base.store.readContent(range),
        scanDisk: first((vault) => base.store.scanDisk(vault)),
        // The transfer lanes: each flushes what it writes itself, and its answer passes the barrier.
        openUpload: (command) => base.store.openUpload(command),
        putChunk: (command) => base.store.putChunk(command),
        storeContent: first((command) => base.store.storeContent(command)),
        commit: (transaction) => {
          if (!this.#grouping) return base.store.commit(transaction);
          this.#commits++;
          return store.commit(transaction, "grouped");
        },
        applyPlainFile: (step) => this.#applyPlain(base.store, step),
      },
      evidence: {
        startupCheck: () => base.evidence.startupCheck(),
        recordServed: (state) => {
          if (!this.#grouping && !store.unflushed) return base.evidence.recordServed(state);
          // The newest for each vault. It is written at the barrier, after the journal's flush.
          for (const vault of state.vaults) {
            this.#served.set(vault.vault, { epoch: state.epoch, vaults: [vault] });
          }
          return undefined;
        },
        acceptJournal: first((state) => base.evidence.acceptJournal(state)),
        adoptVolume: first(() => base.evidence.adoptVolume()),
      },
      retention: {
        floor: (vault) => base.retention.floor(vault),
        contentHeld: (vault, hash) => base.retention.contentHeld(vault, hash),
        runMaintenance: first((vault) => base.retention.runMaintenance(vault)),
      },
      auth: {
        authenticate: (token, vault) => base.auth.authenticate(token, vault),
        bindLineage: first((device, lineage) => base.auth.bindLineage(device, lineage)),
      },
      guard: {
        consult: first((request) => base.guard.consult(request)),
        consultDiskChanges: first((batch) => base.guard.consultDiskChanges(batch)),
      },
      alerts: { alert: first((alert) => base.alerts.alert(alert)) },
    };
  }

  /** The driver's `send`. Nothing leaves before the barrier. */
  send(message: Delivered): void {
    if (message.to === "live-update" && (this.#grouping || this.#options.store.unflushed)) {
      this.#hints.set(message.connection, message);
      return;
    }
    this.barrier();
    // A request has one answer, and with it the write lane is done with the request.
    if (message.to === "connection" && message.connection === this.#answerTo) {
      this.#grouping = false;
      this.#answerTo = null;
    }
    this.#options.deliver(message);
    if (this.#plain.length > 0) this.#options.wake();
  }

  /**
   * Makes durable everything that was committed, then writes what was served, then lets the kept
   * hints go. Does nothing when nothing waits.
   */
  barrier(): void {
    const { store, evidence, deliver, onGroup } = this.#options;
    if (store.unflushed) {
      store.flush();
      onGroup?.(this.#commits);
    }
    this.#commits = 0;
    if (this.#served.size > 0) {
      const served = [...this.#served.values()];
      this.#served.clear();
      for (const state of served) evidence.recordServed(state);
    }
    if (this.#hints.size > 0) {
      const hints = [...this.#hints.values()];
      this.#hints.clear();
      for (const hint of hints) deliver(hint);
    }
  }

  #applyPlain(
    base: DriverPorts["store"],
    step: PlainFileStep,
  ): ReturnType<ServerStore["applyPlainFile"]> {
    if (this.#grouping && this.#plain.length < KEPT_PLAIN_LIMIT) {
      this.#keep(step);
      return { kind: "waiting" };
    }
    // The machine's retry timer came by while the change still waits here for its turn. It is not
    // written inside the write lane, where every device would wait for it: it keeps its turn.
    if (this.#kept.has(nameOf(step))) return { kind: "waiting" };
    this.barrier();
    const result = base.applyPlainFile(step);
    // It waits for a change that is kept here: it takes its turn behind that one.
    if (this.#plain.length > 0 && this.#plain.length < KEPT_PLAIN_LIMIT && isWaiting(result)) {
      this.#keep(step);
    }
    return result;
  }

  #keep(step: PlainFileStep): void {
    const name = nameOf(step);
    if (this.#kept.has(name)) return;
    this.#kept.add(name);
    this.#plain.push(step);
  }

  /**
   * The driver's `idleWork`: writes one kept change of the plain files. True while more are kept.
   * A change that fails or waits stays pending in the journal for the machine's retry timer.
   */
  idleWork(): boolean {
    if (this.#grouping) return false;
    const step = this.#plain.shift();
    if (step === undefined) return false;
    // From here on the change is the machine's again: if it fails or must wait now, the retry
    // timer writes it in the write lane and alerts the owner, as before.
    this.#kept.delete(nameOf(step));
    this.barrier();
    this.#options.store.applyPlainFile(step);
    if (this.#plain.length === 0) this.#plain = [];
    return this.#plain.length > 0;
  }
}

/** One change of the plain files, as the journal names it. */
function nameOf(step: PlainFileStep): string {
  return [step.vaultId, step.seq, step.ordinal, step.fileId].join(" ");
}

function isWaiting(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { kind?: unknown }).kind === "waiting"
  );
}

/** A message for the driver's initiator never reaches `send`: the driver resolves it itself. */
export type { OutboundMessage };
