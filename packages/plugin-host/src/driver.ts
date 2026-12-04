/**
 * The driver that runs the device machine in a plugin (machine-interface rules M1 to M6).
 *
 * Inputs are stepped one at a time, in arrival order, and never from inside a step. At most one
 * effect is in flight. Its result returns as an input, while events, timers, hints and answers that
 * arrive meanwhile are stepped at once. A durable effect that throws has no result, so it is a crash:
 * the state and everything in flight are dropped, and the machine starts again from durable state.
 *
 * A full disk is such a crash with a wait: no machine runs until there may be room again
 * (`FullPause`), and it does not count as a restart. What users do meanwhile stays in the vault,
 * where the scan of the next start finds it.
 *
 * A machine that says "syncing" has something under way: an effect, an answer it waits for, or a
 * timer to try again. One that says so and has none of them will not get on by itself, however long
 * the user waits. The driver looks for that and says so (`onStalled`), so that "syncing" is never
 * shown for good. It changes nothing in the machine, which goes on as soon as anything reaches it.
 */
import {
  type DeviceConfig,
  type DeviceEffect,
  type DeviceInput,
  deviceMachine,
} from "@obsidockd/device-core";
import { withAttachedContents } from "@obsidockd/device-core/attach";
import {
  breaksDurableEffectRule,
  type DeviceEnv,
  type DeviceStore,
  type DeviceStoreSnapshot,
  type IntentResult,
  type LocalVault,
  type Machine,
  type MaybePromise,
  type Response,
} from "@obsidockd/protocol";
import { type DiskFull, FullPause, fullSource, VaultFullError } from "./disk-full.js";
import type { Exchange, SyncNetwork } from "./net/client.js";
import type { DevicePorts, HostClock, HostLog, HostRandom, StopReason } from "./ports.js";
import { MachineTimers } from "./timers.js";

/** Restarts allowed within `RESTART_WINDOW_MS` before the driver stops. */
export const MAX_RESTARTS = 3;
export const RESTART_WINDOW_MS = 300_000;
/** How often a machine that says "syncing" is looked at. */
export const STALL_LOOK_MS = 20_000;
/** So many looks in a row that find it at rest, and it is stalled. */
export const STALL_LOOKS = 3;

export type DeviceMachine = Machine<unknown, DeviceInput, DeviceEffect, DeviceEnv>;

/** The vault as the driver needs it: the port, and what a start asks of it. */
export interface DriverVault extends LocalVault {
  beginStart(staged: DeviceStore["readStaged"]): void;
  /** Puts back what an interrupted change left, before the machine changes anything. */
  recover(snapshot: Pick<DeviceStoreSnapshot, "intents"> | null): Promise<void>;
}

export interface DriverOptions {
  readonly config: DeviceConfig;
  readonly machine?: DeviceMachine;
  readonly ports: DevicePorts;
  readonly vault: DriverVault;
  readonly network: SyncNetwork;
  readonly clock: HostClock;
  readonly random: HostRandom;
  readonly log: HostLog;
  /** X7-A: whether a local change waits while the app is in the background. */
  readonly holdChangesInBackground?: boolean;
  /** The machine starts or ends, so event sources open or drop what they hold. */
  readonly onStart?: () => void;
  readonly onEnd?: () => void;
  /** The driver gave up. Nothing runs until a new driver is made. */
  readonly onStopped?: (reason: StopReason) => void;
  /**
   * Resolves once the events that have arrived were decided. With `turn`, also those of the
   * platform's next task.
   */
  readonly caughtUp?: (turn: boolean) => Promise<void>;
  /** The app did not run for about this long. */
  readonly onGap?: (ms: number) => void;
  /** The device is full and sync is paused, or that is over. */
  readonly onDiskFull?: (full: DiskFull | null) => void;
  /**
   * The machine says "syncing" and has nothing under way that could end it, or that is over: it got
   * on, said something else, or ended.
   */
  readonly onStalled?: (stalled: boolean) => void;
}

/** One start of the machine. Everything asynchronous checks that its run is still the current one. */
interface Run {
  readonly id: number;
  state: unknown;
  store: DeviceStore | null;
  stepping: boolean;
  readonly inputs: DeviceInput[];
  /** The effect in flight, and when it has settled. */
  inFlight: { readonly effect: number; readonly settled: Promise<void> } | null;
  /** The answer waited for, with the effect that asked. */
  answering: { readonly effect: number; readonly exchange: Exchange<unknown> } | null;
  readonly cancelled: Promise<void>;
  readonly cancel: () => void;
}

class RuleError extends Error {}

/** What a parked or cancelled effect ends with: nothing, because its run is over. */
const NO_RESULT: unique symbol = Symbol("no result");

export class DeviceDriver {
  readonly #options: DriverOptions;
  readonly #machine: DeviceMachine;
  readonly #env: DeviceEnv;
  readonly #timers: MachineTimers;
  readonly #restarts: number[] = [];
  #run: Run | null = null;
  #runs = 0;
  /** Started and not yet stopped. A restart under way keeps it true. */
  #alive = false;
  /** What an ended run still had in flight. */
  #settling: Promise<void> = Promise.resolve();
  #background = false;
  #wakes: (() => void)[] = [];
  readonly #full: FullPause;
  /** The state the machine reported last in this run, or null before its first report. */
  #said: string | null = null;
  #stallTimer: unknown = null;
  /** Looks in a row that found a machine saying "syncing" at rest. */
  #restLooks = 0;
  #stalled = false;

  constructor(options: DriverOptions) {
    this.#options = options;
    this.#machine = options.machine ?? (deviceMachine as DeviceMachine);
    this.#env = {
      random: (bytes) => {
        const out = new Uint8Array(bytes);
        options.random.fill(out);
        return out;
      },
    };
    this.#timers = new MachineTimers(options.clock, {
      fire: (purpose, effect) => {
        if (purpose === "reply" && effect !== undefined) this.#replyLate(effect);
        this.feed({ kind: "timer", purpose, ...(effect === undefined ? {} : { effect }) });
      },
      gap: (ms) => {
        this.feed({ kind: "app-state", state: "suspended" });
        this.feed({ kind: "app-state", state: "resumed" });
        options.onGap?.(ms);
      },
    });
    const { ports } = options;
    this.#full = new FullPause({
      clock: options.clock,
      ...(ports.freeSpace === undefined ? {} : { freeSpace: () => ports.freeSpace?.() ?? null }),
      resume: () => {
        options.log.write("disk-full-trying");
        this.#beginSettled();
      },
      changed: (full) => {
        if (full === null) options.log.write("disk-full-over");
        this.#tell(() => options.onDiskFull?.(full));
      },
    });
  }

  /** Why sync is paused, or null when the device is not known to be full. */
  get diskFull(): DiskFull | null {
    return this.#full.view;
  }

  /** The user asks for a try now, while the device is full. */
  retryNow(): void {
    this.#full.tryNow();
  }

  get running(): boolean {
    return this.#run !== null;
  }

  /** True while the machine says "syncing" and has nothing under way that could end it. */
  get stalled(): boolean {
    return this.#stalled;
  }

  /** The machine's state, for a reader that only looks. */
  get state(): unknown {
    return this.#run?.state;
  }

  start(): void {
    if (this.#alive) return;
    this.#alive = true;
    this.#restarts.length = 0;
    // A stopped run may still have an effect in flight, and two must never overlap.
    this.#beginSettled();
  }

  /** Drops the state, the same as a crash, and resolves once nothing is in flight any more. */
  async stop(): Promise<void> {
    this.#alive = false;
    this.#endRun();
    this.#full.end();
    await this.#settling;
  }

  /**
   * Hands the machine one input. Dropped, with the answer false, while no machine runs, as a crash
   * would lose it.
   */
  feed(input: DeviceInput): boolean {
    if (input.kind === "app-state") this.#noteAppState(input.state);
    const run = this.#run;
    if (run === null) {
      if (!this.#full.waiting) this.#options.log.write("input-dropped");
      return false;
    }
    run.inputs.push(input);
    this.#pump(run);
    return true;
  }

  // Runs.

  #begin(): void {
    let cancel = (): void => {};
    const cancelled = new Promise<void>((resolve) => {
      cancel = resolve;
    });
    const run: Run = {
      id: ++this.#runs,
      state: undefined,
      store: null,
      stepping: false,
      inputs: [],
      inFlight: null,
      answering: null,
      cancelled,
      cancel,
    };
    this.#run = run;
    this.#options.log.write("machine-started", { run: run.id });
    try {
      run.state = this.#machine.start(this.#options.config);
    } catch {
      this.#crash(run);
      return;
    }
    this.#timers.start();
    this.#options.onStart?.();
    run.inputs.push({ kind: "start" });
    this.#pump(run);
  }

  #current(run: Run): boolean {
    return this.#run === run;
  }

  /** Ends the current run. What it has in flight is left to settle, and is told to no one. */
  #endRun(): void {
    const run = this.#run;
    if (run === null) return;
    this.#run = null;
    run.inputs.length = 0;
    run.answering?.exchange.abandon();
    run.answering = null;
    run.cancel();
    this.#timers.clear();
    this.#noteStatus(null);
    this.#options.onEnd?.();
    const { store, inFlight } = run;
    const { closeStore } = this.#options.ports;
    this.#settling = Promise.all([this.#settling, inFlight?.settled]).then(async () => {
      if (store === null || closeStore === undefined) return;
      try {
        await closeStore(store);
      } catch {
        // A store that cannot close holds nothing the next one could lose.
      }
    });
  }

  /** Rule M6. The next start waits until nothing of this run can still write. */
  #crash(run: Run, effect: DeviceEffect | null = null, error: unknown = null): void {
    if (!this.#current(run)) return;
    this.#endRun();
    const source = effect === null ? null : fullSource(error);
    if (effect !== null && source !== null) {
      const bytes = error instanceof VaultFullError ? error.bytes : sizeOf(effect);
      const waitMs = this.#full.refused({ source, effect: effect.kind, bytes });
      this.#options.log.write("disk-full", { vault: source === "vault", waitMs });
      return;
    }
    const now = this.#options.clock.nowMs();
    this.#restarts.push(now);
    while ((this.#restarts[0] as number) < now - RESTART_WINDOW_MS) this.#restarts.shift();
    if (this.#restarts.length > MAX_RESTARTS) {
      this.#alive = false;
      this.#full.end();
      this.#options.onStopped?.("restarting-too-often");
      return;
    }
    this.#options.log.write("machine-restarting", { within: this.#restarts.length });
    this.#beginSettled();
  }

  #beginSettled(): void {
    void this.#settling.then(() => {
      if (this.#alive && this.#run === null) this.#begin();
    });
  }

  // Stepping.

  #pump(run: Run): void {
    if (run.stepping) return;
    run.stepping = true;
    try {
      for (;;) {
        const input = run.inputs.shift();
        if (input === undefined || !this.#current(run)) return;
        const { state, effects } = this.#machine.step(run.state, input, this.#env);
        run.state = state;
        const [effect] = effects;
        if (effect === undefined) continue;
        if (effects.length > 1 || run.inFlight !== null || breaksDurableEffectRule(effects)) {
          throw new RuleError("a second effect left before the result of the first");
        }
        this.#launch(run, effect);
      }
    } catch (error) {
      this.#options.log.write(error instanceof RuleError ? "rule-broken" : "machine-step-threw");
      this.#crash(run);
    } finally {
      run.stepping = false;
    }
  }

  #launch(run: Run, effect: DeviceEffect): void {
    const landed = (): boolean => {
      // A transfer its reply timer ended is no longer in flight, and its result is told to no one.
      const mine = run.inFlight?.effect === effect.id;
      if (mine) run.inFlight = null;
      return mine && this.#current(run);
    };
    const performed = Promise.resolve().then(() => this.#perform(run, effect));
    const settled = performed.then(
      (value) => {
        if (!landed() || value === NO_RESULT) return;
        this.#noteRoom(effect, value);
        const result = { effect: effect.kind, value: value === undefined ? null : value };
        this.feed({ kind: "effect-result", id: effect.id, result: result as never });
      },
      (error: unknown) => {
        if (!landed()) return;
        this.#options.log.write("effect-threw");
        this.#crash(run, effect, error);
      },
    );
    run.inFlight = { effect: effect.id, settled };
  }

  // Performing.

  async #perform(run: Run, effect: DeviceEffect): Promise<unknown> {
    // A run that ended between the step and this moment never performs the effect.
    if (!this.#current(run)) return NO_RESULT;
    const { ports, vault, network } = this.#options;
    switch (effect.kind) {
      case "load-durable":
        return this.#load(run);
      case "read-capabilities":
        return ports.capabilities.selectiveSyncRules();
      case "device-commit":
        return this.#store(run).commit(effect.transaction);
      case "stage-content":
        return this.#store(run).stage(effect.hash, effect.bytes);
      case "hash-content":
        return ports.hasher.hash(effect.bytes);
      case "vault-read":
        return this.#afterEvents(run, false, () => vault.read(effect.path));
      case "vault-hash":
        return this.#afterEvents(run, false, () => vault.hash(effect.path));
      case "vault-list":
        return this.#afterEvents(run, true, () => vault.list());
      case "read-staged":
        return effect.range === null
          ? this.#store(run).readStaged(effect.hash)
          : this.#store(run).readStaged(effect.hash, effect.range);
      case "vault-apply":
        return this.#whenShown(run, () => vault.applyIntent(effect.intent));
      case "send": {
        const token = await this.#token();
        if (!this.#current(run)) return NO_RESULT;
        // Small contents travel inside the push that names them, read from the store as it leaves.
        let { request } = effect;
        if (effect.attach !== undefined && effect.attach.length > 0) {
          const store = this.#store(run);
          request = await withAttachedContents(effect, (hash) => store.readStaged(hash));
          if (!this.#current(run)) return NO_RESULT;
        }
        this.#leave(run, effect, network.send(request, token), (response) => {
          this.feed(
            response === null ? { kind: "connection-lost" } : { kind: "response", response },
          );
        });
        return null;
      }
      case "send-capabilities":
        this.#leave(run, effect, network.capabilities(effect.request), (capabilities) => {
          this.feed(
            capabilities === null
              ? { kind: "connection-lost" }
              : { kind: "capabilities", capabilities },
          );
        });
        return null;
      case "transfer":
        return this.#transfer(run, effect);
      case "merge":
        // A merge that cannot run is a conflict, which keeps both versions.
        return this.#answerOr(() => ports.merge.merge(effect.input), {
          kind: "conflict",
          reason: "merge-failed",
        });
      case "validate":
        return this.#answerOr(
          () => ports.merge.validate({ path: effect.path, content: effect.content }),
          { kind: "rejected", reason: "validation-failed" },
        );
      case "request-held-choice": {
        const { request } = effect;
        this.#tell(() =>
          request.scope === "one"
            ? ports.choices.requestChoice(request.item)
            : ports.choices.requestBulkChoice(request.items),
        );
        return null;
      }
      case "report-status":
        this.#noteStatus(effect.state);
        this.#tell(() => ports.status.status(effect.state, effect.detail));
        return null;
      case "notify-user":
        this.#tell(() => ports.status.notify(effect.code, effect.detail));
        return null;
      case "schedule-timer":
        this.#timers.schedule(effect.purpose, effect.delayMs);
        return null;
      default:
        return effect satisfies never;
    }
  }

  /**
   * What the vault showed reaches the core after the events that came meanwhile, as the simulator
   * delivers them (rule K11). Otherwise a listing overtakes the event of a move it already shows, and
   * the core takes the moved files for missing. A run that ends waits for nothing: its event sources
   * let go, and a decision under way ends by itself.
   */
  async #afterEvents<T>(run: Run, turn: boolean, look: () => MaybePromise<T>): Promise<T> {
    const seen = await look();
    const { caughtUp } = this.#options;
    if (caughtUp !== undefined && this.#current(run)) {
      await Promise.race([caughtUp(turn), run.cancelled]);
    }
    return seen;
  }

  async #load(run: Run): Promise<DeviceStoreSnapshot | { kind: "lost" }> {
    const store = await this.#options.ports.openStore();
    run.store = store;
    const loaded = await store.load();
    const snapshot = "kind" in loaded ? null : loaded;
    const { vault } = this.#options;
    vault.beginStart((hash, range) => store.readStaged(hash, range));
    await vault.recover(snapshot);
    return loaded;
  }

  #store(run: Run): DeviceStore {
    if (run.store === null) throw new Error("the store has not been opened");
    return run.store;
  }

  /** On a phone no local change starts in the background (5.2), where a kill is likelier. */
  async #whenShown(
    run: Run,
    change: () => MaybePromise<IntentResult>,
  ): Promise<IntentResult | typeof NO_RESULT> {
    while (this.#background) {
      const woken = new Promise<void>((resolve) => {
        this.#wakes.push(resolve);
      });
      await Promise.race([woken, run.cancelled]);
      if (!this.#current(run)) return NO_RESULT;
    }
    return change();
  }

  async #token(): Promise<string | null> {
    try {
      return await this.#options.ports.identity.token();
    } catch {
      return null;
    }
  }

  async #answerOr<T>(ask: () => MaybePromise<T>, otherwise: T): Promise<T> {
    try {
      return await ask();
    } catch {
      this.#options.log.write("effect-threw");
      return otherwise;
    }
  }

  /** A sink never throws into the core. */
  #tell(say: () => void): void {
    try {
      say();
    } catch {
      this.#options.log.write("sink-threw");
    }
  }

  /** What a result says about room for the next write. */
  #noteRoom(effect: DeviceEffect, value: unknown): void {
    if (effect.kind === "vault-apply") {
      const { kind } = value as IntentResult;
      if (kind !== "applied" && kind !== "already-applied") return;
    }
    this.#full.succeeded(effect.kind, sizeOf(effect));
    // Any other status is reported only once no write is left to be made.
    if (effect.kind === "report-status" && effect.state !== "syncing") this.#full.quiet();
  }

  // Answers (FR-014, FR-145).

  /** The request leaves: its reply timer starts, and its answer becomes an input once. */
  #leave<Answer>(
    run: Run,
    effect: Extract<DeviceEffect, { kind: "send" | "send-capabilities" }>,
    exchange: Exchange<Answer>,
    deliver: (answer: Answer | null) => void,
  ): void {
    run.answering?.exchange.abandon();
    run.answering = { effect: effect.id, exchange };
    this.#timers.schedule("reply", effect.replyTimeoutMs, effect.id);
    void exchange.answer.then((answer) => {
      // An answer that is no longer waited for must not be taken for a newer request's.
      if (!this.#current(run) || run.answering?.effect !== effect.id) {
        this.#options.log.write("answer-dropped");
        return;
      }
      run.answering = null;
      deliver(answer);
    });
  }

  async #transfer(
    run: Run,
    effect: Extract<DeviceEffect, { kind: "transfer" }>,
  ): Promise<Response | null | typeof NO_RESULT> {
    const token = await this.#token();
    if (!this.#current(run)) return NO_RESULT;
    const exchange = this.#options.network.transfer(effect.request, token);
    run.answering?.exchange.abandon();
    run.answering = { effect: effect.id, exchange };
    this.#timers.schedule("reply", effect.replyTimeoutMs, effect.id);
    const cancelled: Promise<typeof NO_RESULT> = run.cancelled.then(() => NO_RESULT);
    const answer = await Promise.race([exchange.answer, cancelled]);
    if (run.answering?.effect === effect.id) run.answering = null;
    return answer;
  }

  /**
   * The reply timer of this effect fired. An answer after it is dropped, and a failure after it
   * must not be taken for the failure of a newer request.
   */
  #replyLate(effect: number): void {
    const run = this.#run;
    if (run?.answering?.effect !== effect) return;
    run.answering.exchange.abandon();
    run.answering = null;
    // The machine takes a transfer's late reply as its failure and goes on at once (FR-145).
    if (run.inFlight?.effect === effect) run.inFlight = null;
  }

  // A machine that says "syncing" and does nothing.

  /** The machine reported a state, or, with null, its run ended. */
  #noteStatus(state: string | null): void {
    this.#said = state;
    this.#restLooks = 0;
    if (state !== "syncing") {
      if (this.#stallTimer !== null) this.#options.clock.clearTimer(this.#stallTimer);
      this.#stallTimer = null;
      this.#setStalled(false);
      return;
    }
    this.#lookSoon();
  }

  #lookSoon(): void {
    if (this.#stallTimer !== null) return;
    this.#stallTimer = this.#options.clock.setTimer(() => {
      this.#stallTimer = null;
      this.#look();
    }, STALL_LOOK_MS);
  }

  /**
   * A timer's task falls between the machine's steps. A machine at work has an effect in flight
   * then, waits for an answer, or has a timer to try again, so one look can tell work from rest.
   * Several are asked for, because an event of the vault may be on its way to the machine.
   */
  #look(): void {
    const run = this.#run;
    if (run === null || this.#said !== "syncing") return;
    const atRest =
      !run.stepping &&
      run.inputs.length === 0 &&
      run.inFlight === null &&
      run.answering === null &&
      !this.#timers.waiting;
    this.#restLooks = atRest ? this.#restLooks + 1 : 0;
    // A machine found at work has got on: what it says is true again.
    if (!atRest) this.#setStalled(false);
    else if (this.#restLooks >= STALL_LOOKS) this.#setStalled(true);
    this.#lookSoon();
  }

  #setStalled(stalled: boolean): void {
    if (this.#stalled === stalled) return;
    this.#stalled = stalled;
    this.#options.log.write(stalled ? "sync-stalled" : "sync-stalled-over");
    this.#tell(() => this.#options.onStalled?.(stalled));
  }

  // App state.

  #noteAppState(state: Extract<DeviceInput, { kind: "app-state" }>["state"]): void {
    if (this.#run !== null) {
      if (state === "suspended") this.#timers.suspend();
      else if (state !== "background") this.#timers.resume();
    }
    if (state === "background") this.#background = this.#options.holdChangesInBackground === true;
    if (this.#background) this.#full.hide();
    if (state !== "returned-to-app") return;
    this.#background = false;
    this.#full.show();
    const wakes = this.#wakes;
    this.#wakes = [];
    for (const wake of wakes) wake();
  }
}

/** The bytes an effect asks room for, where it says so. */
function sizeOf(effect: DeviceEffect): number | null {
  return effect.kind === "stage-content" ? effect.bytes.length : null;
}
