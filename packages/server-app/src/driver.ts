/**
 * Runs the server machine on real ports, as the simulation kernel's driver runs it on its doubles.
 *
 * One input at a time reaches `step`. Each effect is performed after the step that emitted it, and
 * its result is the next input. The rules the kernel checks are checked here too, and a broken rule,
 * a step that throws or a port that fails is a crash: the driver performs nothing more, and the
 * process ends and starts again (rule M6).
 *
 * Requests, owner actions and timers wait in a queue of the driver's own, and at most one of them
 * waits inside the machine. So a request whose client has gone before its turn is dropped without
 * having changed anything, and the queue has a bound. Work the machine queues for itself, such as
 * the next file of a restore, still takes its turn between them.
 */
import {
  breaksDurableEffectRule,
  type EpochId,
  isDurableEffectKind,
  type MergePolicy,
  type ServerEnv,
} from "@obsidockd/protocol";
import {
  type ActionResult,
  type AlertSink,
  type AuthPort,
  type DeleteGuardPort,
  type OutboundMessage,
  type OwnerAction,
  type RequestInput,
  type RestoreEvidencePort,
  type RetentionPort,
  type ServerEffect,
  type ServerEffectResult,
  type ServerInput,
  type ServerMachineConfig,
  type ServerOriginChange,
  type ServerPhase,
  type ServerState,
  type ServerStore,
  type ServerTimerPurpose,
  serverMachine,
} from "@obsidockd/server-core";

export interface DriverPorts {
  readonly store: ServerStore;
  readonly retention: RetentionPort;
  readonly evidence: RestoreEvidencePort;
  readonly auth: AuthPort;
  readonly guard: DeleteGuardPort;
  readonly merge: MergePolicy;
  readonly alerts: AlertSink;
}

export type Delivered = Exclude<OutboundMessage, { readonly to: "initiator" }>;

export interface DriverOptions {
  readonly config: ServerMachineConfig;
  readonly ports: DriverPorts;
  readonly env: ServerEnv;
  /** Delivers an answer or a hint. It must not throw. */
  readonly send: (message: Delivered) => void;
  /** Called when the server's phase changes. It must not throw. */
  readonly onPhase?: (phase: ServerPhase) => void;
  /** Called once, when the driver has crashed. */
  readonly onCrash: (cause: unknown, effect: ServerEffect["kind"] | null) => void;
  /** The most inputs that may wait for the write lane. */
  readonly queueLimit?: number;
  /**
   * Told of each request, owner action, change or timer as the write lane takes it from the queue,
   * before the machine sees it. It must not throw.
   */
  readonly onLaneInput?: (input: ServerInput) => void;
  /**
   * Work for the moments the server has nothing to do: called between two turns of the event loop
   * while no effect of any lane is in flight and no input waits, once the server serves.
   * It does one small piece and answers whether more is left. It runs as the lane's own work would,
   * never beside an effect of the write lane. A throw is a crash, as a failed effect is.
   */
  readonly idleWork?: () => boolean;
}

/** The write lane's own inputs. A transfer runs beside it, so it never waits here. */
type QueuedInput = Extract<
  ServerInput,
  { kind: "request" | "owner-action" | "server-origin-change" | "timer" }
>;

/** A change of a file from the admin page. The disk watcher's are not sent yet. */
export type WebChange = Exclude<ServerOriginChange, { readonly origin: "disk-watcher" }>;

interface Queued {
  readonly input: QueuedInput;
  /** True once nobody waits for the answer, so an input that never started is dropped. */
  readonly abandoned: () => boolean;
  readonly dropped: () => void;
}

export class DriverRuleError extends Error {
  override readonly name = "DriverRuleError";
}

export const QUEUE_LIMIT = 1_000;
/** The longest delay `setTimeout` takes. */
const MAX_TIMER_MS = 2_147_483_647;
const TRANSFER_LANE_DURABLE: ReadonlySet<string> = new Set(["open-upload", "put-chunk"]);

export class ServerDriver {
  readonly #options: DriverOptions;
  readonly #limit: number;
  #state: ServerState;
  readonly #inbox: ServerInput[] = [];
  #queue: Queued[] = [];
  readonly #inFlight = new Map<string, Promise<void>>();
  readonly #timers = new Map<ServerTimerPurpose, NodeJS.Timeout>();
  readonly #initiators = new Map<string, (result: ActionResult | null) => void>();
  #nextCorrelation = 1;
  #stepping = false;
  #started = false;
  /** No new input is taken. */
  #closing = false;
  /** Nothing more is performed. */
  #halted = false;
  #idleWaiters: (() => void)[] = [];
  /** A turn of the event loop is asked for, to do idle work in. */
  #idleAsked = false;

  constructor(options: DriverOptions) {
    this.#options = options;
    this.#limit = options.queueLimit ?? QUEUE_LIMIT;
    this.#state = serverMachine.start(options.config);
  }

  start(): void {
    if (this.#started) throw new DriverRuleError("the driver was already started");
    this.#started = true;
    this.#deliver({ kind: "start" });
  }

  phase(): ServerPhase {
    return this.#state.phase;
  }

  /** The current epoch, or null before startup has settled it. */
  epoch(): EpochId | null {
    const phase = this.#state.phase;
    return phase.kind === "held" || phase.kind === "serving" ? phase.epoch : null;
  }

  waiting(): number {
    return this.#queue.length;
  }

  crashedOrStopped(): boolean {
    return this.#halted;
  }

  /** Notes a vault opened after startup so periodic retention and device-state checks include it. */
  noteVault(vault: import("@obsidockd/protocol").VaultId): void {
    if (this.#state.phase.kind !== "serving") return;
    if (this.#state.phase.vaultIds.includes(vault)) return;
    this.#state = {
      ...this.#state,
      phase: { ...this.#state.phase, vaultIds: [...this.#state.phase.vaultIds, vault] },
    };
  }

  /** Runs `work` once no lane effect is in flight, or returns null if the server is stopping. */
  async whenIdle<T>(work: () => T | Promise<T>): Promise<T | null> {
    if (this.#closing || this.#halted) return null;
    if (!this.#idle()) {
      await new Promise<void>((resolve) => {
        this.#idleWaiters.push(resolve);
      });
    }
    if (this.#closing || this.#halted) return null;
    return await work();
  }

  /** Queues a sequenced request. False when it cannot be taken, and nothing was queued. */
  request(input: RequestInput, abandoned: () => boolean, dropped: () => void): boolean {
    if (this.#closing || this.#halted || this.#queue.length >= this.#limit) return false;
    this.#queue.push({ input, abandoned, dropped });
    this.#pump();
    return true;
  }

  /** Starts a transfer or capabilities request in a lane of its own. */
  transfer(input: RequestInput): boolean {
    if (this.#closing || this.#halted) return false;
    this.#deliver(input);
    return true;
  }

  /** Null when the server stopped before the action took its turn, or cannot take it. */
  ownerAction(action: OwnerAction): Promise<ActionResult | null> {
    return this.#initiate("owner", (correlation) => ({
      kind: "owner-action",
      correlation,
      action,
    }));
  }

  /** The same for a change of a file from the admin page. */
  webChange(change: WebChange): Promise<ActionResult | null> {
    return this.#initiate("web", (correlation) => ({
      kind: "server-origin-change",
      correlation,
      change,
    }));
  }

  #initiate(
    by: string,
    inputOf: (correlation: string) => QueuedInput,
  ): Promise<ActionResult | null> {
    if (this.#closing || this.#halted || this.#queue.length >= this.#limit) {
      return Promise.resolve(null);
    }
    const correlation = `${by}-${this.#nextCorrelation++}`;
    return new Promise((resolve) => {
      this.#initiators.set(correlation, resolve);
      const dropped = (): void => {
        this.#initiators.delete(correlation);
        resolve(null);
      };
      this.#queue.push({ input: inputOf(correlation), abandoned: () => false, dropped });
      this.#pump();
    });
  }

  /**
   * Stops. Waiting inputs are dropped, since none of them has changed anything. What already runs
   * has `graceMs` to finish. After that the effect in hand ends and nothing more is performed, which
   * is safe at any point, because a start after a crash is.
   */
  async stop(graceMs: number): Promise<void> {
    this.#closing = true;
    this.#dropQueue();
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    if (!this.#idle() && !this.#halted) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, graceMs);
        this.#idleWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    this.#halted = true;
    await Promise.all(this.#inFlight.values());
    this.#endInitiators();
  }

  // Inputs and steps.

  #deliver(input: ServerInput): void {
    this.#inbox.push(input);
    this.#pump();
  }

  #pump(): void {
    if (this.#stepping) return;
    this.#stepping = true;
    try {
      while (!this.#halted) {
        const input = this.#inbox.shift() ?? this.#nextQueued();
        if (input === null) break;
        this.#step(input);
      }
    } catch (cause) {
      this.#crash(cause, null);
    } finally {
      this.#stepping = false;
    }
    if (this.#idle()) this.#tellIdle();
    if (this.#laneRests()) this.wakeIdleWork();
  }

  /** The oldest queued input somebody still waits for, when none already waits in the machine. */
  #nextQueued(): ServerInput | null {
    const held = this.#state.write.waiting.some(
      ({ kind }) =>
        kind === "request" ||
        kind === "owner-action" ||
        kind === "server-origin-change" ||
        kind === "timer",
    );
    if (held) return null;
    for (let next = this.#queue.shift(); next !== undefined; next = this.#queue.shift()) {
      if (!next.abandoned()) {
        this.#options.onLaneInput?.(next.input);
        return next.input;
      }
      next.dropped();
    }
    return null;
  }

  /**
   * Nothing of the write lane is under way and nothing waits for it, and no transfer is under way
   * either: a device that waits for an answer goes before work that can wait.
   */
  #laneRests(): boolean {
    return (
      this.#started &&
      !this.#closing &&
      !this.#halted &&
      !this.#stepping &&
      this.#state.phase.kind === "serving" &&
      this.#inFlight.size === 0 &&
      this.#inbox.length === 0 &&
      this.#queue.length === 0 &&
      this.#state.write.job === null &&
      this.#state.write.inFlight === null &&
      this.#state.write.outbox.length === 0 &&
      this.#state.write.waiting.length === 0
    );
  }

  /** Asks for a turn of the event loop in which idle work may run. */
  wakeIdleWork(): void {
    if (this.#idleAsked || this.#options.idleWork === undefined) return;
    this.#idleAsked = true;
    setImmediate(() => {
      this.#idleAsked = false;
      if (!this.#laneRests()) return;
      let more = false;
      try {
        more = this.#options.idleWork?.() ?? false;
      } catch (cause) {
        this.#crash(cause, null);
        return;
      }
      if (more) this.wakeIdleWork();
    });
  }

  #step(input: ServerInput): void {
    const { state, effects } = serverMachine.step(this.#state, input, this.#options.env);
    this.#check(effects);
    const before = this.#state.phase;
    this.#state = state;
    if (before.kind !== state.phase.kind) this.#options.onPhase?.(state.phase);
    for (const effect of effects) this.#emit(effect);
  }

  /** Rules M3 and FR-124, checked before the step's state or effects are accepted. */
  #check(effects: readonly ServerEffect[]): void {
    if (breaksDurableEffectRule(effects)) {
      throw new DriverRuleError("a durable effect did not leave alone");
    }
    const busy = new Set<string>(this.#inFlight.keys());
    for (const effect of effects) {
      if (busy.has(effect.lane)) throw new DriverRuleError("a lane emitted while busy");
      busy.add(effect.lane);
      if (
        effect.lane !== "write" &&
        isDurableEffectKind(effect.kind) &&
        !TRANSFER_LANE_DURABLE.has(effect.kind)
      ) {
        throw new DriverRuleError("a durable effect left outside the write lane");
      }
    }
  }

  #emit(effect: ServerEffect): void {
    const running = this.#run(effect).catch((cause: unknown) => this.#crash(cause, effect.kind));
    this.#inFlight.set(effect.lane, running);
  }

  /** Each effect waits for its own turn of the event loop, so a long push never starves the rest. */
  async #run(effect: ServerEffect): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (this.#halted) {
      this.#inFlight.delete(effect.lane);
      return;
    }
    const value = await this.#perform(effect);
    this.#inFlight.delete(effect.lane);
    if (this.#halted) return;
    const result = { effect: effect.kind, value: value ?? null } as ServerEffectResult;
    this.#deliver({ kind: "effect-result", id: effect.id, result });
  }

  async #perform(effect: ServerEffect): Promise<unknown> {
    const { store, retention, evidence, auth, guard, merge, alerts } = this.#options.ports;
    switch (effect.kind) {
      case "load-boot":
        return store.loadBoot();
      case "startup-check":
        return evidence.startupCheck();
      case "read-pending":
        return store.readPending(effect.vault);
      case "disk-check":
        return store.scanDisk(effect.vault);
      case "consult-disk-guard":
        return guard.consultDiskChanges(effect.batch);
      case "authenticate":
        return auth.authenticate(effect.token, effect.vault);
      case "read-request-facts":
        return {
          facts: await store.readRequestFacts(effect.query),
          floor: await retention.floor(effect.query.vault),
        };
      case "read-op-facts":
        return {
          facts: await store.readOpFacts(effect.query),
          floor: await retention.floor(effect.query.vault),
        };
      case "read-page":
        return store.readPage(effect.query);
      case "read-manifest":
        return store.readManifest(effect.query);
      case "read-state-at":
        return store.readStateAt(effect.query);
      case "read-device-states":
        return {
          states: await store.readDeviceStates(effect.vault),
          floor: await retention.floor(effect.vault),
        };
      case "read-content":
        return store.readContent(effect.range);
      case "consult-guard":
        return guard.consult(effect.request);
      case "validate-merge":
        return effect.check === "mergeability"
          ? merge.mergeability(effect.path)
          : merge.validate({ path: effect.path, content: effect.content });
      case "open-upload":
        return store.openUpload(effect.command);
      case "put-chunk":
        return store.putChunk(effect.command);
      case "store-content":
        return store.storeContent(effect.command);
      case "commit":
        return store.commit(effect.transaction);
      case "apply-plain-file":
        return store.applyPlainFile(effect.step);
      case "bind-lineage":
        return auth.bindLineage(effect.device, effect.lineage);
      case "record-evidence":
        return evidence.recordServed(effect.served);
      case "accept-journal":
        return evidence.acceptJournal(effect.served);
      case "adopt-volume":
        return evidence.adoptVolume();
      case "run-retention":
        return retention.runMaintenance(effect.vault);
      case "send":
        return this.#send(effect.message);
      case "alert":
        return alerts.alert(effect.alert);
      case "schedule-timer":
        return this.#schedule(effect.purpose, effect.delayMs);
      default:
        return effect satisfies never;
    }
  }

  #send(message: OutboundMessage): void {
    if (message.to !== "initiator") {
      this.#options.send(message);
      return;
    }
    const resolve = this.#initiators.get(message.correlation);
    this.#initiators.delete(message.correlation);
    resolve?.(message.result);
  }

  /** A timer asked for again replaces the one still running for that purpose. */
  #schedule(purpose: ServerTimerPurpose, delayMs: number): void {
    if (this.#closing) return;
    clearTimeout(this.#timers.get(purpose));
    const fire = (): void => {
      this.#timers.delete(purpose);
      if (this.#closing || this.#halted) return;
      const input: QueuedInput = { kind: "timer", purpose };
      this.#queue.push({ input, abandoned: () => false, dropped: () => {} });
      this.#pump();
    };
    this.#timers.set(purpose, setTimeout(fire, Math.min(delayMs, MAX_TIMER_MS)));
  }

  // Ending.

  #idle(): boolean {
    return this.#inFlight.size === 0 && this.#inbox.length === 0 && this.#queue.length === 0;
  }

  #tellIdle(): void {
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const tell of waiters) tell();
  }

  #dropQueue(): void {
    const queue = this.#queue;
    this.#queue = [];
    for (const item of queue) item.dropped();
  }

  #endInitiators(): void {
    const waiting = [...this.#initiators.values()];
    this.#initiators.clear();
    for (const resolve of waiting) resolve(null);
  }

  #crash(cause: unknown, effect: ServerEffect["kind"] | null): void {
    if (this.#halted) return;
    this.#halted = true;
    this.#closing = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    this.#dropQueue();
    this.#endInitiators();
    this.#tellIdle();
    this.#options.onCrash(cause, effect);
  }
}
