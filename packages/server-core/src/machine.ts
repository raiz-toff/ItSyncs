/**
 * The server machine (machine-interface sections 2 and 4).
 *
 * `step` never builds an effect list by hand. A handler only plans effects into a lane's outbox,
 * and `settle`, the single exit of every step, decides what may leave. That is how rule M3 holds
 * by construction:
 *
 * - a lane has at most one effect in flight, so the next effect waits for the last one's result;
 * - a durable effect leaves alone, and is held back to a later step if anything else left first.
 *
 * A job sees only the result of the last effect it planned, so a job that must react to an
 * effect's result plans that effect last.
 *
 * Every input that reads facts and may then commit runs in the one write lane, first in, first
 * out (FR-124): sequenced requests, owner actions, server-origin changes, timer work, and a
 * transfer rejection that must record a hold. Transfers run beside it, each in its own lane.
 *
 * Behaviour that a later task builds is marked with `notImplemented(...)`. Each marked path fails
 * closed: it acknowledges nothing, commits nothing and advances no cursor.
 */
import type {
  DeviceId,
  EpochId,
  Machine,
  MachineConfig,
  RevisionId,
  Seq,
  ServerEnv,
  ServerTimeMs,
  Step,
  VaultId,
  VaultPath,
} from "@obsidockd/protocol";
import {
  plainRetryMsOf,
  retentionIntervalMsOf,
  type ServerMachineConfig,
  serverConfigOf,
} from "./config.js";
import {
  advanceDeviceStateWork,
  beginDeviceStateWork,
  type DeviceStateJob,
  deviceStateIntervalMsOf,
} from "./device-state.js";
import {
  type ActionRefusalReason,
  type ConnectionId,
  isDurableServerEffect,
  NOT_IMPLEMENTED,
  type NotImplemented,
  notImplemented,
  type PlannedServerEffect,
  SERVER_TIMER_PURPOSES,
  type ServerEffect,
  type ServerEffectKind,
  type ServerEffectResult,
  type ServerLaneId,
  type ServerTimerPurpose,
} from "./effects.js";
import {
  advanceHoldAction,
  advanceOwnerJob,
  beginHoldAction,
  beginOwnerJob,
  type HoldActionJob,
  isBuiltOwnerAction,
  isHoldOwnerAction,
  type OwnerJob,
} from "./owner-actions.js";
import type { Advance, StepContext } from "./pipeline.js";
import type { SyncHoldReason } from "./ports/index.js";
import {
  advanceSequenced,
  beginSequenced,
  type ReadRequest,
  readRequest,
  type SequencedJob,
} from "./request-pipeline.js";
import {
  advanceDiskWatch,
  advanceOriginJob,
  beginDiskWatch,
  beginWebChange,
  type DiskWatchJob,
  type OriginJob,
} from "./server-origin.js";
import {
  advanceStartup,
  beginStartup,
  isReadableStartupResult,
  type StartupAdvance,
  type StartupJob,
} from "./startup.js";
import { answersOnly, heldRule } from "./sync-hold.js";
import { advanceTimerWork, beginTimerWork, scheduleTimer, type TimerJob } from "./timer-work.js";
import {
  advanceTransfer,
  beginTransfer,
  type Handoff,
  type TransferAdvance,
  type TransferJob,
} from "./transfer.js";
import {
  advanceVaultAction,
  advanceVaultStep,
  beginVaultAction,
  beginVaultStep,
  isVaultJobAction,
  type VaultActionJob,
  type VaultStepJob,
  vaultJobWork,
} from "./vault-restore.js";

export type { ServerMachineConfig } from "./config.js";
export type { PlainRetryJob, RetentionJob, TimerJob } from "./timer-work.js";

// Inputs (section 4.1).

export const OWNER_ACTION_KINDS = [
  "accept-hold",
  "restore-hold",
  "decide-later",
  "confirm-restore",
  "adopt-volume",
  "confirm-device-list",
  "restore-file",
  "restore-vault",
  "undo-vault-restore",
  "delete-undo-point",
  "use-disk-version",
  "use-disk-version-all",
] as const;
export type OwnerActionKind = (typeof OWNER_ACTION_KINDS)[number];

export { HELD_OWNER_ACTIONS } from "./sync-hold.js";

export interface OwnerAction {
  readonly action: OwnerActionKind;
  readonly vault: VaultId | null;
  /** The hold, file, finding or undo point the action names. */
  readonly target: string | null;
  /**
   * `restore-file` only: the revision the owner saw as the file's current one when choosing. The
   * core never fills it in, and a `restore-file` that names none is refused (FR-038).
   */
  readonly base?: RevisionId | null;
  /**
   * `restore-vault` only: the vault's head the owner saw when choosing the restore. The core never
   * fills it in, and a `restore-vault` that names none is refused (FR-126, decision V).
   */
  readonly head?: Seq | null;
}

export type ServerOriginChange =
  /** The base is the last revision written to the path, so the input carries none. */
  | { readonly origin: "disk-watcher"; readonly vault: VaultId; readonly path: VaultPath }
  | {
      readonly origin: "web" | "api";
      readonly action: "create" | "edit" | "move" | "delete";
      readonly vault: VaultId;
      readonly path: VaultPath;
      /** The revision the initiator last read. The core never fills it in (FR-038). */
      readonly base: RevisionId | null;
      /** The bytes a create or edit carries. */
      readonly content?: Uint8Array;
      /** Where a move takes the file. */
      readonly toPath?: VaultPath;
    };

export interface RequestInput {
  readonly kind: "request";
  readonly connection: ConnectionId;
  readonly token: string | null;
  /** The encoded request. It is only read here, so a malformed body cannot throw. */
  readonly body: unknown;
}

export interface OwnerActionInput {
  readonly kind: "owner-action";
  readonly correlation: string;
  readonly action: OwnerAction;
}

export interface ServerOriginChangeInput {
  readonly kind: "server-origin-change";
  readonly correlation: string;
  readonly change: ServerOriginChange;
}

export interface TimerInput {
  readonly kind: "timer";
  readonly purpose: ServerTimerPurpose;
}

export type ServerInput =
  | { readonly kind: "start" }
  | RequestInput
  | { readonly kind: "effect-result"; readonly id: number; readonly result: ServerEffectResult }
  | OwnerActionInput
  | ServerOriginChangeInput
  | TimerInput;

export type ServerInputKind = ServerInput["kind"];

/** A transfer rejection the write lane finishes, because it records a hold. Never an input. */
export interface HandoffWork {
  readonly kind: "handoff";
  readonly handoff: Handoff;
}

/** The next file of a vault's unfinished restore or undo job (section 4.7). Never an input. */
export interface VaultJobWork {
  readonly kind: "vault-job";
  readonly vault: VaultId;
}

/** The work that runs one at a time in the write lane (FR-124). */
export type LaneInput =
  | RequestInput
  | OwnerActionInput
  | ServerOriginChangeInput
  | TimerInput
  | HandoffWork
  | VaultJobWork;

// State.

export type ServerPhase =
  /** `start` has returned and the `start` input has not arrived. */
  | { readonly kind: "created" }
  /** `blocked` names the unbuilt startup step that keeps the server from serving. */
  | { readonly kind: "starting"; readonly blocked: NotImplemented | null }
  | { readonly kind: "held"; readonly epoch: EpochId; readonly reason: SyncHoldReason }
  | { readonly kind: "serving"; readonly epoch: EpochId; readonly vaultIds: readonly VaultId[] };

export type ServerPhaseKind = ServerPhase["kind"];

/** An emitted effect whose result has not returned. */
export interface EffectTicket {
  readonly id: number;
  readonly kind: ServerEffectKind;
}

export type WriteJob =
  | StartupJob
  /** Stays in the lane, so nothing queued behind it can run. */
  | { readonly job: "startup"; readonly stage: "blocked" }
  | SequencedJob
  | TimerJob
  | DeviceStateJob
  | OwnerJob
  | HoldActionJob
  | OriginJob
  | DiskWatchJob
  | VaultActionJob
  | VaultStepJob
  /** Waits for the last effect of an answer that needs no further decision. */
  | { readonly job: "reply" };

export interface LaneCore {
  readonly outbox: readonly PlannedServerEffect[];
  readonly inFlight: EffectTicket | null;
}

export interface WriteLane extends LaneCore {
  readonly job: WriteJob | null;
  /** Lane inputs waiting their turn, oldest first. A crash loses them (section 4.4). */
  readonly waiting: readonly LaneInput[];
}

export interface TransferLane extends LaneCore {
  readonly lane: `transfer:${number}`;
  readonly job: TransferJob | null;
}

export type IgnoredReason =
  | "already-started"
  | "not-started"
  | "unknown-effect"
  | "result-kind-mismatch"
  | "malformed-input"
  | "dropped-while-held"
  | "not-allowed-while-held";

/** What the last step did with an input it did not act on (rule M7). */
export type StepNote =
  | { readonly note: "ignored"; readonly reason: IgnoredReason }
  | { readonly note: typeof NOT_IMPLEMENTED; readonly detail: NotImplemented };

export interface ServerState {
  readonly phase: ServerPhase;
  /** The pure policies `start` received. */
  readonly config: ServerMachineConfig;
  /**
   * False when `start` was given no crypto port. The server may then answer from a hold, which
   * needs no secret, but never serves (fail closed).
   */
  readonly hasSecret: boolean;
  readonly startedAtMs: ServerTimeMs | null;
  readonly nextEffectId: number;
  readonly nextTransferLane: number;
  readonly write: WriteLane;
  readonly transfers: readonly TransferLane[];
  /** Transfers that arrived before startup finished. */
  readonly parkedTransfers: readonly RequestInput[];
  /** Devices that made an accepted request since start, per vault, which receive hints. */
  readonly liveDevices: Readonly<Record<VaultId, readonly DeviceId[]>>;
  /** Timers already requested and not yet fired, so none is requested twice. */
  readonly timersScheduled: readonly ServerTimerPurpose[];
  readonly lastNote: StepNote | null;
}

// Planning and settling: the only way an effect leaves the machine.

type LaneRef = "write" | TransferLane["lane"];

function laneAt(state: ServerState, ref: LaneRef): LaneCore | undefined {
  return ref === "write" ? state.write : state.transfers.find((lane) => lane.lane === ref);
}

function updateLane(
  state: ServerState,
  ref: LaneRef,
  change: (lane: LaneCore) => LaneCore,
): ServerState {
  if (ref === "write") return { ...state, write: { ...state.write, ...change(state.write) } };
  return {
    ...state,
    transfers: state.transfers.map((lane) =>
      lane.lane === ref ? { ...lane, ...change(lane) } : lane,
    ),
  };
}

/** Adds effects to the end of a lane's outbox. Nothing leaves until `settle` allows it. */
export function planEffects(
  state: ServerState,
  ref: LaneRef,
  effects: readonly PlannedServerEffect[],
): ServerState {
  return updateLane(state, ref, (lane) => ({ ...lane, outbox: [...lane.outbox, ...effects] }));
}

/**
 * Rule M3. Each lane may send its next effect only when it has none in flight. A durable effect
 * leaves only as the sole effect of the step. One held back here leaves on a later step, and such
 * a step always exists, because whatever left first returns a result.
 */
export function settle(state: ServerState): Step<ServerState, ServerEffect> {
  let next = state;
  const effects: ServerEffect[] = [];
  const refs: readonly LaneRef[] = ["write", ...state.transfers.map((lane) => lane.lane)];
  for (const ref of refs) {
    const lane = laneAt(next, ref);
    const head = lane?.outbox[0];
    if (lane === undefined || head === undefined || lane.inFlight !== null) continue;
    const durable = isDurableServerEffect(head.kind);
    if (durable && effects.length > 0) continue;
    const id = next.nextEffectId;
    next = updateLane({ ...next, nextEffectId: id + 1 }, ref, (current) => ({
      ...current,
      outbox: current.outbox.slice(1),
      inFlight: { id, kind: head.kind },
    }));
    effects.push({ ...head, id, lane: ref as ServerLaneId } as ServerEffect);
    if (durable) break;
  }
  // A transfer lane whose job ended and whose last effect returned is closed.
  next = {
    ...next,
    transfers: next.transfers.filter(
      (lane) => lane.job !== null || lane.outbox.length > 0 || lane.inFlight !== null,
    ),
  };
  return { state: next, effects };
}

function noted(state: ServerState, note: StepNote): ServerState {
  return { ...state, lastNote: note };
}

function ignored(state: ServerState, reason: IgnoredReason): ServerState {
  return noted(state, { note: "ignored", reason });
}

function markedUnbuilt(state: ServerState, detail: NotImplemented): ServerState {
  return noted(state, { note: NOT_IMPLEMENTED, detail });
}

// The context every pipeline reads.

function contextOf(state: ServerState, env: ServerEnv): StepContext {
  const config = state.config;
  const phase = state.phase;
  const epoch = phase.kind === "held" || phase.kind === "serving" ? phase.epoch : ("" as EpochId);
  return {
    config,
    nowMs: env.nowMs(),
    random: (bytes) => env.random(bytes),
    epoch,
    held: phase.kind === "held" ? phase.reason : null,
    liveDevices: (vault) => state.liveDevices[vault] ?? [],
  };
}

const TRANSFER_REQUEST_KINDS: readonly string[] = [
  "upload-status",
  "upload-chunk",
  "download",
  "capabilities",
];

function isTransferBody(body: unknown): boolean {
  const kind = (body as { kind?: unknown } | null)?.kind;
  return typeof kind === "string" && TRANSFER_REQUEST_KINDS.includes(kind);
}

function refuseAction(correlation: string, reason: ActionRefusalReason): PlannedServerEffect {
  return {
    kind: "send",
    message: { to: "initiator", correlation, result: { kind: "refused", reason } },
  };
}

// Applying what a pipeline asks for.

function enterHeld(state: ServerState, reason: SyncHoldReason): ServerState {
  if (state.phase.kind !== "serving" && state.phase.kind !== "held") return state;
  return { ...state, phase: { kind: "held", epoch: state.phase.epoch, reason } };
}

function addLive(state: ServerState, vault: VaultId, device: DeviceId): ServerState {
  const known = state.liveDevices[vault] ?? [];
  const vaults =
    state.phase.kind === "serving" && !state.phase.vaultIds.includes(vault)
      ? { ...state.phase, vaultIds: [...state.phase.vaultIds, vault] }
      : state.phase;
  if (known.includes(device)) return { ...state, phase: vaults };
  return {
    ...state,
    phase: vaults,
    liveDevices: { ...state.liveDevices, [vault]: [...known, device] },
  };
}

/** Requests a timer once until it fires. A null delay requests nothing. */
function armTimer(
  state: ServerState,
  purpose: ServerTimerPurpose,
  delayMs: number | null,
): { state: ServerState; plan: PlannedServerEffect[] } {
  if (delayMs === null || state.timersScheduled.includes(purpose)) return { state, plan: [] };
  return {
    state: { ...state, timersScheduled: [...state.timersScheduled, purpose] },
    plan: [scheduleTimer(purpose, delayMs)],
  };
}

/** The plain-file retry timer (FR-027). */
function retryTimer(state: ServerState): { state: ServerState; plan: PlannedServerEffect[] } {
  return armTimer(state, "plain-file-retry", plainRetryMsOf(state.config));
}

/** The retention timer, when an interval is configured (FR-012). */
function retentionTimer(state: ServerState): { state: ServerState; plan: PlannedServerEffect[] } {
  return armTimer(state, "retention", retentionIntervalMsOf(state.config));
}

/** A timer fired, so it may be requested again. */
function timerFired(state: ServerState, purpose: ServerTimerPurpose): ServerState {
  if (!state.timersScheduled.includes(purpose)) return state;
  return { ...state, timersScheduled: state.timersScheduled.filter((p) => p !== purpose) };
}

/** Applies a write-lane advance: the job, its plan, and any hold, live device or retry it asks for. */
function applyWrite(state: ServerState, next: Advance<WriteJob>, env: ServerEnv): ServerState {
  let current = state;
  if (next.unbuilt !== undefined) current = markedUnbuilt(current, next.unbuilt);
  if (next.touched !== undefined)
    current = addLive(current, next.touched.vault, next.touched.device);
  if (next.hold !== undefined) current = enterHeld(current, next.hold);
  let plan = [...next.plan];
  if (next.retryPlainFiles === true) {
    const timer = retryTimer(current);
    current = timer.state;
    // Prepended, so the job still receives the result of the effect it planned last.
    plan = [...timer.plan, ...plan];
  }
  if (next.rearmRetention === true) {
    const timer = retentionTimer(current);
    current = timer.state;
    plan = [...timer.plan, ...plan];
  }
  if (next.enqueue !== undefined && next.enqueue.length > 0) {
    current = {
      ...current,
      write: { ...current.write, waiting: [...current.write.waiting, ...next.enqueue] },
    };
  }
  if (next.leaveHold === true && next.job === null && current.phase.kind === "held") {
    return leaveHeld(current, plan);
  }
  const job: WriteJob | null = next.job ?? (plan.length > 0 ? { job: "reply" } : null);
  current = planEffects({ ...current, write: { ...current.write, job } }, "write", plan);
  return job === null ? startNextLaneInput(current, env) : current;
}

/**
 * Leaves a hold the plan has committed cleared: startup runs from `load-boot` after the plan's
 * effects, and the phase stays held until steps 2 to 5 finish, so every request waits or is
 * answered `sync-unavailable` until then (FR-131, `sync-hold.ts`).
 */
export function leaveHeld(state: ServerState, plan: readonly PlannedServerEffect[]): ServerState {
  if (state.phase.kind !== "held") return state;
  const begun = beginStartup();
  return planEffects({ ...state, write: { ...state.write, job: begun.job } }, "write", [
    ...plan,
    ...begun.plan,
  ]);
}

// The write lane.

function replyInLane(state: ServerState, effect: PlannedServerEffect): ServerState {
  const withJob: ServerState = { ...state, write: { ...state.write, job: { job: "reply" } } };
  return planEffects(withJob, "write", [effect]);
}

function beginWriteRequest(
  state: ServerState,
  input: RequestInput,
  ctx: StepContext,
  env: ServerEnv,
): ServerState {
  const request: ReadRequest = readRequest(input.connection, input.token, input.body);
  return applyWrite(state, beginSequenced(request, ctx) as Advance<WriteJob>, env);
}

function beginOwnerAction(
  state: ServerState,
  input: OwnerActionInput,
  ctx: StepContext,
  env: ServerEnv,
): ServerState {
  const kind: unknown = input.action?.action;
  if (!OWNER_ACTION_KINDS.some((known) => known === kind)) {
    return ignored(state, "malformed-input");
  }
  if (state.phase.kind === "held" && heldRule(input) === "refuse") {
    return replyInLane(
      ignored(state, "not-allowed-while-held"),
      refuseAction(input.correlation, "server-held"),
    );
  }
  if (typeof kind === "string" && isVaultJobAction(kind)) {
    return applyWrite(state, beginVaultAction(input, kind) as Advance<WriteJob>, env);
  }
  if (typeof kind === "string" && isBuiltOwnerAction(kind)) {
    return applyWrite(state, beginOwnerJob(input, kind, ctx) as Advance<WriteJob>, env);
  }
  if (typeof kind === "string" && isHoldOwnerAction(kind)) {
    return applyWrite(state, beginHoldAction(input, kind, ctx) as Advance<WriteJob>, env);
  }
  return replyInLane(
    markedUnbuilt(state, notImplemented("owner-action")),
    refuseAction(input.correlation, NOT_IMPLEMENTED),
  );
}

function beginOriginChange(
  state: ServerState,
  input: ServerOriginChangeInput,
  ctx: StepContext,
  env: ServerEnv,
): ServerState {
  const change = input.change;
  if (change?.origin === "disk-watcher") {
    // Startup step 5 finds a dropped disk change again.
    if (state.phase.kind === "held" && heldRule(input) === "drop") {
      return ignored(state, "dropped-while-held");
    }
    if (typeof change.vault !== "string" || typeof change.path !== "string") {
      return ignored(state, "malformed-input");
    }
    return applyWrite(state, beginDiskWatch(change.vault, change.path) as Advance<WriteJob>, env);
  }
  if (change?.origin !== "web" && change?.origin !== "api") {
    return ignored(state, "malformed-input");
  }
  if (state.phase.kind === "held" && heldRule(input) === "refuse") {
    return replyInLane(
      ignored(state, "not-allowed-while-held"),
      refuseAction(input.correlation, "server-held"),
    );
  }
  if (change.action !== "create" && (change.base === null || change.base === undefined)) {
    return replyInLane(state, refuseAction(input.correlation, "base-required"));
  }
  return applyWrite(
    state,
    beginWebChange(input.correlation, change, ctx) as Advance<WriteJob>,
    env,
  );
}

function beginTimer(state: ServerState, input: TimerInput, env: ServerEnv): ServerState {
  const purpose = input.purpose;
  if (!SERVER_TIMER_PURPOSES.includes(purpose)) return ignored(state, "malformed-input");
  // The timer has fired whatever happens next, so a later serving phase may request it again.
  const fired = timerFired(state, purpose);
  if (fired.phase.kind === "held" && heldRule(input) === "drop") {
    return ignored(fired, "not-allowed-while-held");
  }
  if (purpose === "device-state") return beginDeviceStateTimer(fired, env);
  const vaults = fired.phase.kind === "serving" ? fired.phase.vaultIds : [];
  return applyWrite(fired, beginTimerWork(purpose, vaults) as Advance<WriteJob>, env);
}

/** The device-state timer (FR-106), when an interval is configured. */
function deviceStateTimer(state: ServerState): { state: ServerState; plan: PlannedServerEffect[] } {
  return armTimer(state, "device-state", deviceStateIntervalMsOf(state.config));
}

/** Device-state evaluation runs while serving and while held; a held server reads its vaults. */
function beginDeviceStateTimer(state: ServerState, env: ServerEnv): ServerState {
  const vaults = state.phase.kind === "serving" ? state.phase.vaultIds : null;
  const timer = deviceStateTimer(state);
  const work = beginDeviceStateWork(vaults, env.nowMs());
  // Prepended, so the job still receives the result of the effect it planned last.
  const next = { ...work, plan: [...timer.plan, ...work.plan] } as Advance<WriteJob>;
  return applyWrite(timer.state, next, env);
}

/** The phase decides at the moment an input takes its turn, not when it arrived. */
function beginLaneInput(
  state: ServerState,
  input: LaneInput,
  ctx: StepContext,
  env: ServerEnv,
): ServerState {
  switch (input.kind) {
    case "request":
      return beginWriteRequest(state, input, ctx, env);
    case "owner-action":
      return beginOwnerAction(state, input, ctx, env);
    case "server-origin-change":
      return beginOriginChange(state, input, ctx, env);
    case "timer":
      return beginTimer(state, input, env);
    case "vault-job":
      // A running job pauses while held, and startup resumes it when the hold ends (section 4.7).
      if (state.phase.kind === "held") return ignored(state, "dropped-while-held");
      return applyWrite(state, beginVaultStep(input) as Advance<WriteJob>, env);
    case "handoff":
      // Decided before the hold in force began: answer it, and keep that hold's record.
      if (state.phase.kind === "held" && heldRule(input) === "answer-only") {
        return applyWrite(state, { job: null, plan: answersOnly(input.handoff.plan) }, env);
      }
      return applyWrite(
        state,
        { job: null, plan: input.handoff.plan, hold: input.handoff.hold },
        env,
      );
    default:
      return input satisfies never;
  }
}

/** Starts waiting inputs until one of them needs an effect, or none is left. */
function startNextLaneInput(state: ServerState, env: ServerEnv): ServerState {
  let next = state;
  while (next.write.job === null && (next.phase.kind === "held" || next.phase.kind === "serving")) {
    const [input, ...rest] = next.write.waiting;
    if (input === undefined) break;
    const ctx = contextOf(next, env);
    if (ctx === null) break;
    next = beginLaneInput({ ...next, write: { ...next.write, waiting: rest } }, input, ctx, env);
  }
  return next;
}

function enqueueLaneInput(state: ServerState, input: LaneInput, env: ServerEnv): ServerState {
  const queued = { ...state, write: { ...state.write, waiting: [...state.write.waiting, input] } };
  return startNextLaneInput(queued, env);
}

// Transfers run beside the write lane, each in its own lane.

function applyTransfer(
  state: ServerState,
  ref: TransferLane["lane"],
  next: TransferAdvance,
): ServerState {
  let current = state;
  if (next.unbuilt !== undefined) current = markedUnbuilt(current, next.unbuilt);
  current = {
    ...current,
    transfers: current.transfers.map((lane) =>
      lane.lane === ref ? { ...lane, job: next.job } : lane,
    ),
  };
  current = planEffects(current, ref, next.plan);
  if (next.handoff !== undefined) {
    const work: HandoffWork = { kind: "handoff", handoff: next.handoff };
    current = {
      ...current,
      write: { ...current.write, waiting: [...current.write.waiting, work] },
    };
  }
  return current;
}

function openTransfer(state: ServerState, input: RequestInput, ctx: StepContext): ServerState {
  const lane: TransferLane["lane"] = `transfer:${state.nextTransferLane}`;
  const opened: ServerState = {
    ...state,
    nextTransferLane: state.nextTransferLane + 1,
    transfers: [...state.transfers, { lane, job: null, outbox: [], inFlight: null }],
  };
  const request = readRequest(input.connection, input.token, input.body);
  return applyTransfer(opened, lane, beginTransfer(request, ctx));
}

function releaseParkedTransfers(state: ServerState, env: ServerEnv): ServerState {
  let next: ServerState = { ...state, parkedTransfers: [] };
  for (const input of state.parkedTransfers) {
    const ctx = contextOf(next, env);
    if (ctx === null) break;
    next = openTransfer(next, input, ctx);
  }
  return next;
}

// Startup (section 4.3).

function applyStartup(state: ServerState, given: StartupAdvance, env: ServerEnv): ServerState {
  let current = state;
  let next = given;
  // With no secret nothing can be issued or verified, so startup goes no further than a hold.
  const pending = next.job;
  const towardHold =
    pending?.stage === "startup-check" ||
    (pending?.stage === "new-epoch" && pending.after.kind === "held");
  const towardServing =
    next.end?.kind === "serving" || (next.end === undefined && pending !== null && !towardHold);
  if (!state.hasSecret && towardServing) {
    next = {
      job: null,
      plan: [],
      end: { kind: "blocked", detail: notImplemented("secret-missing") },
    };
  }
  if (next.skipped !== undefined) current = markedUnbuilt(current, next.skipped);
  const end = next.end;
  if (end === undefined) {
    return planEffects(
      { ...current, write: { ...current.write, job: next.job } },
      "write",
      next.plan,
    );
  }
  switch (end.kind) {
    case "blocked":
      return markedUnbuilt(
        {
          ...current,
          phase: { kind: "starting", blocked: end.detail },
          write: { ...current.write, job: { job: "startup", stage: "blocked" } },
        },
        end.detail,
      );
    case "held":
    case "serving": {
      const phase: ServerPhase =
        end.kind === "held"
          ? { kind: "held", epoch: end.epoch, reason: end.reason }
          : { kind: "serving", epoch: end.epoch, vaultIds: end.vaults };
      let plan = [...next.plan];
      current = { ...current, phase };
      if (end.kind === "serving" && end.retry) {
        const timer = retryTimer(current);
        current = timer.state;
        plan = [...timer.plan, ...plan];
      }
      if (end.kind === "serving") {
        const timer = retentionTimer(current);
        current = timer.state;
        plan = [...timer.plan, ...plan];
      }
      const stateTimer = deviceStateTimer(current);
      current = stateTimer.state;
      plan = [...stateTimer.plan, ...plan];
      if (end.kind === "serving" && end.resume !== undefined) {
        // Step 6: an unfinished restore or undo job resumes in the lane (section 4.7).
        const resumed = end.resume.map(vaultJobWork);
        current = {
          ...current,
          write: { ...current.write, waiting: [...current.write.waiting, ...resumed] },
        };
      }
      const job: WriteJob | null = plan.length > 0 ? { job: "reply" } : null;
      current = planEffects({ ...current, write: { ...current.write, job } }, "write", plan);
      current = releaseParkedTransfers(current, env);
      return startNextLaneInput(current, env);
    }
    default:
      return end satisfies never;
  }
}

// Advancing after an effect returns.

function advanceWriteLane(
  state: ServerState,
  result: ServerEffectResult,
  env: ServerEnv,
): ServerState {
  const job = state.write.job;
  if (job === null) return state;
  const ctx = contextOf(state, env);
  switch (job.job) {
    case "startup": {
      if (job.stage === "blocked" || ctx === null) return state;
      if (!isReadableStartupResult(result.effect, result.value)) {
        return ignored(state, "malformed-input");
      }
      return applyStartup(state, advanceStartup(job, result.effect, result.value, ctx), env);
    }
    case "reply":
      return startNextLaneInput({ ...state, write: { ...state.write, job: null } }, env);
    case "request":
      if (ctx === null) return state;
      return applyWrite(
        state,
        advanceSequenced(job, result.effect, result.value, ctx) as Advance<WriteJob>,
        env,
      );
    case "owner":
      if (ctx === null) return state;
      return applyWrite(
        state,
        advanceOwnerJob(job, result.effect, result.value, ctx) as Advance<WriteJob>,
        env,
      );
    case "owner-hold":
      if (ctx === null) return state;
      return applyWrite(
        state,
        advanceHoldAction(job, result.effect, result.value, ctx) as Advance<WriteJob>,
        env,
      );
    case "origin":
      if (ctx === null) return state;
      return applyWrite(
        state,
        advanceOriginJob(job, result.effect, result.value, ctx) as Advance<WriteJob>,
        env,
      );
    case "disk-watch":
      if (ctx === null) return state;
      return applyWrite(
        state,
        advanceDiskWatch(job, result.effect, result.value, ctx) as Advance<WriteJob>,
        env,
      );
    case "vault-action":
      if (ctx === null) return state;
      return applyWrite(
        state,
        advanceVaultAction(job, result.effect, result.value, ctx) as Advance<WriteJob>,
        env,
      );
    case "vault-step":
      if (ctx === null) return state;
      return applyWrite(
        state,
        advanceVaultStep(job, result.effect, result.value, ctx) as Advance<WriteJob>,
        env,
      );
    case "plain-retry":
    case "retention":
      return applyWrite(
        state,
        advanceTimerWork(job, result.effect, result.value) as Advance<WriteJob>,
        env,
      );
    case "device-state":
      return applyWrite(
        state,
        advanceDeviceStateWork(job, result.effect, result.value) as Advance<WriteJob>,
        env,
      );
    default:
      return job satisfies never;
  }
}

function advanceTransferLane(
  state: ServerState,
  ref: TransferLane["lane"],
  result: ServerEffectResult,
  env: ServerEnv,
): ServerState {
  const lane = state.transfers.find((candidate) => candidate.lane === ref);
  const ctx = contextOf(state, env);
  if (lane === undefined || lane.job === null || ctx === null) return state;
  const next = applyTransfer(
    state,
    ref,
    advanceTransfer(lane.job, result.effect, result.value, ctx),
  );
  // A handed-off rejection waits in the write lane, and starts now if the lane is free.
  return startNextLaneInput(next, env);
}

function findLaneOfEffect(state: ServerState, id: number): LaneRef | null {
  if (state.write.inFlight?.id === id) return "write";
  return state.transfers.find((lane) => lane.inFlight?.id === id)?.lane ?? null;
}

function onEffectResult(
  state: ServerState,
  input: Extract<ServerInput, { kind: "effect-result" }>,
  env: ServerEnv,
): ServerState {
  const ref = findLaneOfEffect(state, input.id);
  if (ref === null) return ignored(state, "unknown-effect");
  const ticket = laneAt(state, ref)?.inFlight;
  const result: ServerEffectResult | undefined = input.result;
  // A wrong result leaves the ticket in flight, so the lane stops rather than guessing.
  if (ticket?.kind !== result?.effect || result === undefined) {
    return ignored(state, "result-kind-mismatch");
  }
  const cleared = updateLane(state, ref, (lane) => ({ ...lane, inFlight: null }));
  if ((laneAt(cleared, ref)?.outbox.length ?? 0) > 0) return cleared;
  return ref === "write"
    ? advanceWriteLane(cleared, result, env)
    : advanceTransferLane(cleared, ref, result, env);
}

function onRequest(state: ServerState, input: RequestInput, env: ServerEnv): ServerState {
  if (state.phase.kind === "created") return ignored(state, "not-started");
  if (!isTransferBody(input.body)) return enqueueLaneInput(state, input, env);
  if (state.phase.kind === "starting") {
    return { ...state, parkedTransfers: [...state.parkedTransfers, input] };
  }
  const ctx = contextOf(state, env);
  if (ctx === null) return ignored(state, "not-started");
  return openTransfer(state, input, ctx);
}

function onStart(state: ServerState, env: ServerEnv): ServerState {
  // A restart arrives as a new machine (rule M6), so a repeat here is never a second startup.
  if (state.phase.kind !== "created") return ignored(state, "already-started");
  const started: ServerState = {
    ...state,
    phase: { kind: "starting", blocked: null },
    startedAtMs: env.nowMs(),
  };
  const begun = beginStartup();
  return planEffects(
    { ...started, write: { ...started.write, job: begun.job } },
    "write",
    begun.plan,
  );
}

function dispatch(state: ServerState, input: ServerInput, env: ServerEnv): ServerState {
  if (typeof input !== "object" || input === null) return ignored(state, "malformed-input");
  switch (input.kind) {
    case "start":
      return onStart(state, env);
    case "effect-result":
      return onEffectResult(state, input, env);
    case "request":
      return onRequest(state, input, env);
    case "owner-action":
    case "server-origin-change":
    case "timer":
      if (state.phase.kind === "created") return ignored(state, "not-started");
      return enqueueLaneInput(state, input, env);
    default:
      input satisfies never;
      return ignored(state, "malformed-input");
  }
}

// The machine.

function startState(given: MachineConfig): ServerState {
  const { config, hasSecret } = serverConfigOf(given);
  return {
    phase: { kind: "created" },
    config,
    hasSecret,
    startedAtMs: null,
    nextEffectId: 1,
    nextTransferLane: 1,
    write: { job: null, waiting: [], outbox: [], inFlight: null },
    transfers: [],
    parkedTransfers: [],
    liveDevices: {},
    timersScheduled: [],
    lastNote: null,
  };
}

export const serverMachine: Machine<ServerState, ServerInput, ServerEffect, ServerEnv> = {
  start(config: MachineConfig): ServerState {
    return startState(config);
  },
  step(state, input, env) {
    const fresh = state.lastNote === null ? state : { ...state, lastNote: null };
    return settle(dispatch(fresh, input, env));
  },
};
