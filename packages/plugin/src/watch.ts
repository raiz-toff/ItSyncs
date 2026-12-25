/**
 * Looks at what passes between the core, its store and the server, and changes nothing of it. The
 * core's status carries counts and no lists, and none of the server's answers, so the panel and the
 * activity record read them here.
 */
import type { Exchange, SyncNetwork, TurnedDown } from "@obsidockd/plugin-host";
import {
  type BlockedItem,
  blockedKey,
  type CapabilitiesResponse,
  type DeviceStore,
  type DeviceStoreSnapshot,
  type DeviceTransaction,
  type FileId,
  type HeldItem,
  isColdStartKind,
  type KeptCopy,
  type LocalExclusion,
  type MissingItem,
  type OfferRequest,
  type OperationId,
  type OperationResult,
  type PushRequest,
  type QueueItem,
  type Response,
  type SequencedRequest,
  type VaultPath,
} from "@obsidockd/protocol";

export interface ItemLists {
  readonly blocked: readonly BlockedItem[];
  readonly held: readonly HeldItem[];
  readonly missing: readonly MissingItem[];
  readonly exclusions: readonly LocalExclusion[];
}

/** The lists of the store, followed through what is loaded and committed. */
export class StoreWatch {
  readonly #changed: () => void;
  readonly #blocked = new Map<string, BlockedItem>();
  readonly #held = new Map<VaultPath, HeldItem>();
  readonly #missing = new Map<FileId, MissingItem>();
  readonly #exclusions = new Map<FileId, LocalExclusion>();
  readonly #paths = new Map<FileId, VaultPath>();
  readonly #queue = new Map<OperationId, QueueItem>();
  #keptCopies: readonly KeptCopy[] = [];
  #frozenPaths: readonly VaultPath[] = [];

  constructor(changed: () => void) {
    this.#changed = changed;
  }

  /** The server file this device holds at the path, as far as its store says. */
  fileAt(path: string): FileId | null {
    for (const [file, at] of this.#paths) if (at === path) return file;
    return null;
  }

  /** The folders of every file the store knows, the server's files left out here included. */
  knownFolders(): readonly string[] {
    const out = new Set<string>();
    const paths = [...this.#paths.values(), ...[...this.#exclusions.values()].map((e) => e.path)];
    for (const path of paths) {
      const names = path.split("/").slice(0, -1);
      for (let i = 1; i <= names.length; i++) out.add(names.slice(0, i).join("/"));
    }
    return [...out];
  }

  /** The local copies of files the server deleted that this device keeps and does not send. */
  keptCopies(): readonly KeptCopy[] {
    return this.#keptCopies;
  }

  /**
   * Where the changes this device recorded and has not had answered stand, one path for each. A
   * folder move names each of its members' places.
   */
  unsentPaths(): readonly string[] {
    const out: string[] = [];
    const of = (target: QueueItem["target"]): void => {
      if (target.kind === "path") out.push(target.path);
      else if (target.kind === "file") {
        const path = this.#paths.get(target.file);
        if (path !== undefined) out.push(path);
      } else if (target.kind === "members") {
        for (const member of target.members) out.push(member.toPath);
      } else {
        const queued = this.#queue.get(target.operationId);
        if (queued !== undefined && queued.target.kind === "path") out.push(queued.target.path);
      }
    };
    for (const item of this.#queue.values()) {
      if (item.status === "cleared" || item.status === "discarded") continue;
      if (item.status === "reconciling" && this.#frozenPaths.length > 0) continue;
      if (item.lastPath != null) out.push(item.lastPath);
      else of(item.target);
    }
    for (const path of this.#frozenPaths) out.push(path);
    return out;
  }

  lists(): ItemLists {
    return {
      blocked: [...this.#blocked.values()],
      held: [...this.#held.values()],
      missing: [...this.#missing.values()],
      exclusions: [...this.#exclusions.values()],
    };
  }

  /** Where this device holds the file, as far as its store says. */
  pathOf(file: FileId): VaultPath | null {
    return this.#paths.get(file) ?? null;
  }

  watched(store: DeviceStore): DeviceStore {
    return {
      load: async () => {
        const loaded = await store.load();
        this.#take("kind" in loaded ? null : loaded);
        return loaded;
      },
      commit: async (transaction) => {
        await store.commit(transaction);
        this.#apply(transaction);
      },
      stage: (hash, bytes) => store.stage(hash, bytes),
      readStaged: (hash, range) =>
        range === undefined ? store.readStaged(hash) : store.readStaged(hash, range),
    };
  }

  #take(snapshot: DeviceStoreSnapshot | null): void {
    const maps = [
      this.#blocked,
      this.#held,
      this.#missing,
      this.#exclusions,
      this.#paths,
      this.#queue,
    ];
    for (const map of maps) map.clear();
    this.#keptCopies = [];
    this.#frozenPaths = [];
    if (snapshot !== null) {
      this.#apply({
        state: snapshot.state,
        putBindings: snapshot.bindings,
        putQueue: snapshot.queue,
        putBlocked: snapshot.blocked,
        putHeld: snapshot.held,
        putMissing: snapshot.missing,
        putExclusions: snapshot.exclusions,
      });
    } else this.#changed();
  }

  #apply(t: DeviceTransaction): void {
    if (t.state !== undefined) {
      this.#keptCopies = t.state.keptCopies ?? [];
      this.#frozenPaths = (t.state.coldStart?.frozenOffers ?? []).map((o) => o.path);
    }
    for (const id of t.removeQueue ?? []) this.#queue.delete(id);
    for (const item of t.putQueue ?? []) this.#queue.set(item.operationId, item);
    for (const file of t.removeBindings ?? []) this.#paths.delete(file);
    for (const binding of t.putBindings ?? []) this.#paths.set(binding.fileId, binding.path);
    for (const key of t.removeBlocked ?? []) this.#blocked.delete(key);
    for (const item of t.putBlocked ?? []) this.#blocked.set(blockedKey(item), item);
    for (const path of t.removeHeld ?? []) this.#held.delete(path);
    for (const item of t.putHeld ?? []) this.#held.set(item.path, item);
    for (const file of t.removeMissing ?? []) this.#missing.delete(file);
    for (const item of t.putMissing ?? []) this.#missing.set(item.fileId, item);
    for (const file of t.removeExclusions ?? []) this.#exclusions.delete(file);
    for (const item of t.putExclusions ?? []) this.#exclusions.set(item.fileId, item);
    this.#changed();
  }
}

/** Something the server said about one change of this device, in the interface's codes. */
export interface ServerWord {
  readonly code:
    | "conflict-copy"
    | "merged"
    | "revived"
    | "delete-stale"
    | "delete-held"
    | "matched-history"
    | "sent"
    | "full-check-started"
    | "full-check-finished";
  readonly path: string | null;
  readonly file: string | null;
  readonly otherPath: string | null;
  readonly count: number;
}

const WORD: Partial<Record<OperationResult["outcome"], ServerWord["code"]>> = {
  "conflict-copy": "conflict-copy",
  merged: "merged",
  revived: "revived",
  "delete-stale": "delete-stale",
  "delete-held": "delete-held",
  "matched-history": "matched-history",
  committed: "sent",
};

export interface NetworkWatchOptions {
  readonly nowMs: () => number;
  readonly pathOf: (file: FileId) => VaultPath | null;
  readonly say: (word: ServerWord) => void;
  readonly changed: () => void;
}

export class NetworkWatch {
  readonly #options: NetworkWatchOptions;
  /** When a pull last reached the newest state. */
  lastCheckedMs: number | null = null;
  fullCheck: { readonly total: number | null } | null = null;
  capabilities: CapabilitiesResponse | null = null;
  /** Whether the last request of the core had an answer. Null before the first. */
  answered: boolean | null = null;
  /** Why the server took nothing lately. Null once it takes something, or does not answer at all. */
  turnedDown: TurnedDown | null = null;
  /** The word of the request under way. */
  #word: TurnedDown | null = null;

  constructor(options: NetworkWatchOptions) {
    this.#options = options;
  }

  /** The server turned a request down, with a word the person is told. */
  heard(word: TurnedDown): void {
    this.#word = word;
  }

  watched(network: SyncNetwork): SyncNetwork {
    const looking = <A>(call: Exchange<A>, look: (answer: A) => void): Exchange<A> => ({
      answer: call.answer.then((answer) => {
        this.answered = answer !== null;
        const before = this.turnedDown;
        this.turnedDown = answer === null ? this.#word : null;
        this.#word = null;
        if (answer !== null) look(answer);
        if (this.turnedDown !== before) this.#options.changed();
        return answer;
      }),
      abandon: () => call.abandon(),
    });
    return {
      send: (request, token) => {
        this.#leaves(request);
        return looking(network.send(request, token), (answer) => this.#heard(request, answer));
      },
      transfer: (request, token) => network.transfer(request, token),
      capabilities: (request) =>
        looking(network.capabilities(request), (answer) => {
          this.capabilities = answer;
        }),
    };
  }

  #leaves(request: SequencedRequest): void {
    const cold = isColdStartKind(request.kind);
    if (cold && this.fullCheck === null) {
      this.fullCheck = { total: null };
      this.#say("full-check-started");
    } else if (!cold && this.fullCheck !== null) {
      this.fullCheck = null;
      this.#say("full-check-finished");
    } else return;
    this.#options.changed();
  }

  #heard(request: SequencedRequest, answer: Response): void {
    if (answer.kind === "pull-page" && !answer.more) {
      this.lastCheckedMs = this.#options.nowMs();
      this.#options.changed();
    } else if (answer.kind === "manifest-page") {
      this.fullCheck = { total: answer.totalFiles };
    } else if (
      (answer.kind === "push-result" && request.kind === "push") ||
      (answer.kind === "offer-result" && request.kind === "offer")
    ) {
      this.#results(request, answer.results);
    }
  }

  #results(request: PushRequest | OfferRequest, results: readonly OperationResult[]): void {
    const pathOf = this.#pathsOf(request);
    const sent: { path: string | null; file: string | null }[] = [];
    for (const result of results) {
      const code = WORD[result.outcome];
      if (code === undefined) continue;
      const path = pathOf(result);
      const file = result.file ?? null;
      if (code === "sent") sent.push({ path, file });
      else this.#say(code, { path, file, otherPath: result.copy?.path ?? null });
    }
    const only = sent.length === 1 ? sent[0] : undefined;
    if (sent.length > 0) this.#say("sent", { ...only, count: sent.length });
    this.#options.changed();
  }

  #pathsOf(request: PushRequest | OfferRequest): (result: OperationResult) => string | null {
    const named = new Map<string, string>();
    const list = request.kind === "push" ? request.operations : request.offers;
    for (const operation of list) {
      if (operation.kind === "create" || operation.kind === "reconcile-offer") {
        named.set(operation.operationId, operation.path);
      } else if (operation.kind === "move") {
        named.set(operation.operationId, operation.toPath);
      } else if (operation.kind !== "folder-move") {
        const path = this.#options.pathOf(operation.file);
        if (path !== null) named.set(operation.operationId, path);
      }
    }
    return (result) => named.get(result.operationId) ?? result.currentPath ?? null;
  }

  #say(code: ServerWord["code"], more: Partial<ServerWord> = {}): void {
    this.#options.say({ code, path: null, file: null, otherPath: null, count: 1, ...more });
  }
}
