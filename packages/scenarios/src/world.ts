/**
 * The scenario world: the handles every scenario test is written against.
 *
 * Handles do things to the simulated world, and each one is a step of the kernel's schedule, so a
 * scenario replays exactly. `world.expect` reads what is really true: the store's durable layers, the
 * vault doubles and the ghost ledger. It never asks a machine what it believes, because a machine
 * that lied about its own state would then pass its own tests.
 *
 * A world starts empty unless `baseline` asks for the spec's baseline (T084), which is what the
 * `scenario()` helper gives every scenario. A scenario task may add the handles it needs here.
 */
import { AssertionError } from "node:assert";
import type { AppState } from "@obsidockd/device-core";
import {
  type ContentHash,
  type DeviceId,
  type FileId,
  type HoldId,
  type OperationId,
  type Outcome,
  type Seq,
  sha256ContentHash,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type { DeviceState, OwnerActionKind, ServerOriginChange } from "@obsidockd/server-core";
import {
  type CapabilitiesWireRecord,
  type CrashPointId,
  type DeviceMachine,
  type GhostLedger,
  isValidAcknowledgement,
  type MessageFault,
  type NodeId,
  type OutboundFate,
  type PlantedFaultId,
  plantedFault,
  plantedRunOptions,
  type RunResult,
  SCRIPTED_VAULT,
  type ScriptedBoundary,
  type ScriptedCondition,
  ScriptedRun,
  type ScriptedRunOptions,
  type ScriptedSelector,
  type ScriptedStep,
  SERVER_NODE,
  type ServerMachine,
  type TrueState,
  type ViolationKind,
  type WireRecord,
} from "@obsidockd/sim-kernel";
import { type Baseline, seedBaseline } from "./baseline.js";

/** How many retry timers of one device a single `settle` waits for (`World.settle`). */
const RETRIES_AWAITED = 3;
/** The step in which `settle` lets a retry wait pass. Far shorter than any timer of a device. */
const RETRY_WAIT_STEP_MS = 1_000;

/** A merge double's script: the merges and validation results it returns, per path and content. */
export type MergeScript = NonNullable<ScriptedRunOptions["merge"]>;

/** File content in a scenario. A string stands for its UTF-8 bytes. */
export type Content = string | Uint8Array;

export function contentBytes(content: Content): Uint8Array {
  return typeof content === "string" ? utf8Encode(content) : content;
}

export function contentHash(content: Content): ContentHash {
  return sha256ContentHash(contentBytes(content));
}

// Conditions for `settleUntil`.

export function serverCrashed(): ScriptedCondition {
  return { kind: "node-down", node: SERVER_NODE };
}

export function deviceCrashed(device: DeviceId): ScriptedCondition {
  return { kind: "node-down", node: device };
}

export function nodeRunning(node: NodeId): ScriptedCondition {
  return { kind: "node-up", node };
}

export function crashPointReached(point: CrashPointId): ScriptedCondition {
  return { kind: "crash-point", point };
}

export function journalHeadReached(seq: bigint): ScriptedCondition {
  return { kind: "journal-head", seq };
}

// Wire conditions (T112, T113). Each counts messages from the start of the settle that uses it.

/** The device has put its `nth` sequenced request of this kind, such as `push`, on the wire. */
export function requestSent(device: DeviceId, kind: string, nth?: number): ScriptedCondition {
  return {
    kind: "wire",
    event: "request-sent",
    device,
    message: kind,
    ...(nth === undefined ? {} : { nth }),
  };
}

/** The `nth` response of this kind, such as `push-result` or `rejection`, has reached the device. */
export function responseArrived(device: DeviceId, kind: string, nth?: number): ScriptedCondition {
  return {
    kind: "wire",
    event: "response-arrived",
    device,
    message: kind,
    ...(nth === undefined ? {} : { nth }),
  };
}

/** The server has sent the device its `nth` response of this kind, including a transfer's. */
export function responseSent(device: DeviceId, kind: string, nth?: number): ScriptedCondition {
  return {
    kind: "wire",
    event: "response-sent",
    device,
    message: kind,
    ...(nth === undefined ? {} : { nth }),
  };
}

export interface CrashAtOptions {
  /** The boundary, for a crash point that has none built in. */
  readonly at?: ScriptedBoundary;
  /** What happens to messages the node had already sent. Defaults to `drop`. */
  readonly outbound?: OutboundFate;
  /** For a point inside a double's write: how many internal writes land before the crash. */
  readonly insideWrites?: number;
  /** For `P2-inside-intent`: the write tears, leaving this many leading bytes at the path. */
  readonly tornPrefix?: number;
}

export interface NodeHandle {
  /** The node crashes when it reaches this point. A scenario that never reaches it fails. */
  crashAt(point: CrashPointId, options?: CrashAtOptions): void;
  /** Crashes the node now, losing everything it had not flushed. */
  crash(outbound?: OutboundFate): void;
  /** Restarts the crashed node from its durable state alone. */
  restart(): void;
}

export interface ServerHandle extends NodeHandle {
  /** The vault's content quota in bytes, or no quota with null (FR-025). */
  setQuota(bytes: number | null): void;
  /** The next plain-file steps, this many of them, fail with an I/O error and change nothing. */
  failPlainFile(times?: number): void;
  /**
   * Retention maintenance runs once: the floor moves to `floor` when one is given, and the store
   * then compacts the journal as FR-012 allows.
   */
  runRetention(floor?: bigint): void;
  /**
   * Retention tracks this content as a base revision's content, which a later maintenance run may
   * remove once the floor has passed `seq` and nothing else protects it (FR-012).
   */
  retainAsBase(content: Content, seq: bigint): void;
  /**
   * The delete guard answers "hold" under this hold ID to the first delete of this file it is asked
   * about, whether a device or the server itself asks (SP-082, SP-090).
   */
  holdDeletesOf(file: FileId, holdId: HoldId): void;
  /** Something other than the server writes the server's plain file at a path (FR-038). */
  writePlainFile(path: string, content: Content): void;
  /** Something other than the server removes the server's plain file at a path (FR-038). */
  removePlainFile(path: string): void;
  /**
   * A disk edit lands inside the next plain-file step at a path, after the step has checked the
   * file and before it replaces it (FR-142, SP-371). The ledger records it as a disk change when
   * it lands.
   */
  landEditAfterCheck(path: string, content: Content): void;
  /** The owner revokes the device's token, so it is no longer authorised for the vault. */
  revokeToken(device: DeviceId): void;
  /** The owner authorises the device's revoked token again, as pairing it again would. */
  reinstateToken(device: DeviceId): void;
  /**
   * The server's secret is lost and replaced, so its next start commits a new epoch with cause
   * `secret-lost` (FR-010, FR-116). Every device then holds an earlier epoch.
   */
  replaceSecret(): void;
  /**
   * While the server is down, the operator puts back the copy of its whole state, plain files
   * included, taken at this head. With `evidence`, the restore evidence kept apart from the database
   * stays as it was, so startup notices; without it, only a history check can.
   */
  restoreOlderState(toSeq: Seq, evidence: boolean): void;
  /** While the server is down, the operator starts `rebuild-journal` (FR-084). */
  beginRebuildJournal(): void;
  /** While the server is down, `rebuild-journal` ends with a new epoch (FR-084). */
  finishRebuildJournal(): void;
  /** The storage check reports this problem at the server's next start, or none with null (FR-080). */
  storageProblem(problem: "wrong-volume" | "journal-unusable" | null): void;
  /**
   * Every candidate the server's conflict-copy path interface proposes is occupied from now on, or
   * free again with false (FR-133, SP-347).
   */
  copyPathsOccupied(occupied: boolean): void;
}

export interface DeviceHandle extends NodeHandle {
  readonly name: DeviceId;
  /** The user saves new content over the file at `path`. */
  edit(path: string, content: Content): void;
  /** The user saves a file unrelated to anything at `path` before. */
  create(path: string, content: Content): void;
  /** The user deletes the file. */
  remove(path: string): void;
  /** The user renames or moves the file. */
  move(fromPath: string, toPath: string): void;
  /** The user renames or moves a folder, with every file under it. */
  moveFolder(fromPath: string, toPath: string): void;
  /**
   * The user moves these files as one folder move, each to the target given, such as a swap of two
   * paths that no single rename produces (SP-104). Only while down: the device sends it once
   * restarted, and the ledger records each member's move as the user's own.
   */
  scriptFolderMove(members: readonly (readonly [fromPath: string, toPath: string])[]): void;
  /** The file disappears with no vault event, as with cloud eviction or unmounted storage. */
  evict(path: string): void;
  /**
   * The file's content changes with no vault event, as when another program writes it while the
   * app is not watching. The device sees it only when it next reads the file.
   */
  changeUnseen(path: string, content: Content): void;
  /** Connectivity or the app came back, so the device checks in with the server again. */
  resumeSync(): void;
  /** The app changed state. */
  appState(state: AppState): void;
  /** Drops or restores this device's live-update hints. */
  hintChannel(state: "up" | "down"): void;
  /** The user changes which folders this device leaves out of sync (FR-045). */
  selectiveSync(excludedFolders: readonly string[]): void;
  /** The platform holds files up to this many bytes, or any size with null. Only while down. */
  fileLimit(maxFileSize: number | null): void;
  /** The path interface reports that the device cannot represent these paths. Only while down. */
  unrepresentable(paths: readonly string[]): void;
  /**
   * The app is upgraded or downgraded, so its software supports exactly these protocol versions.
   * Only while down, in a world built with `protocol` (`versionZero`).
   */
  protocolVersions(versions: readonly number[]): void;
}

/** The simulated owner. Only an action issued here counts as the owner's decision (G7). */
export interface OwnerHandle {
  /** The owner decides something, naming the hold, file, finding or undo point it concerns. */
  decide(action: OwnerActionKind, target?: string): void;
}

export interface NetworkHandle {
  /** Applies a fault to the one message the selector chooses. It must fire. */
  fault(selector: ScriptedSelector, fault: MessageFault): void;
}

export interface CountExpectation {
  toHaveLength(expected: number): void;
}

export interface ValueExpectation<T> {
  toBe(expected: T): void;
}

export interface FileExpectation {
  toHold(content: Content): void;
  toBeAbsent(): void;
}

/** Every assertion a scenario can make. All of them read true state. */
export interface WorldExpect {
  /** Declares that this run must violate the invariant, and stops the run when it does. */
  violation(invariant: ViolationKind): void;
  /** The outcome durably recorded for an operation, named `O1`, `O2`, ... in the order first sent. */
  outcome(operation: string, outcome: Outcome): void;
  /** The server has recorded no outcome for this operation. */
  noOutcome(operation: string): void;
  /** Every retained revision whose content is this. */
  revisionsHolding(content: Content): CountExpectation;
  /** The entries in the server's journal. */
  journal(): CountExpectation;
  /** The server's flushed journal head. */
  head(): ValueExpectation<bigint>;
  /** The live file the journal has at a path. */
  serverFile(path: string): FileExpectation;
  /** The server's plain file on disk at a path. */
  plainFile(path: string): FileExpectation;
  /** The local file a device really has at a path. */
  deviceFile(device: DeviceId, path: string): FileExpectation;
  /** The operations durably queued on a device. */
  queue(device: DeviceId): CountExpectation;
  /** The cursor a device has durably saved, or null with none. */
  cursor(device: DeviceId): ValueExpectation<bigint | null>;
  /** The kernel crashed a node at this named point. */
  crashReached(point: CrashPointId): void;
  /** The node is crashed now. */
  nodeDown(node: NodeId): void;
  /** The node is running now. */
  nodeUp(node: NodeId): void;
  /** The ledger recorded a valid acknowledgement of this operation reaching a device. */
  acknowledged(operation: string): void;
  /** Any other statement about true state and the ledger. */
  that(description: string, holds: (truth: TrueState, ledger: GhostLedger) => boolean): void;
  /** A statement about what really crossed the wire: every sequenced request and every response. */
  wire(description: string, holds: (wire: readonly WireRecord[]) => boolean): void;
  /** A statement about the capabilities requests and answers that really crossed the wire (FR-094). */
  capabilities(
    description: string,
    holds: (records: readonly CapabilitiesWireRecord[]) => boolean,
  ): void;
  /** The server raised an owner alert of this kind. */
  ownerAlerted(kind: string): void;
  /** The device showed its user a message with this code, and this reason when one is given. */
  userNotified(device: DeviceId, code: string, reason?: string): void;
  /**
   * A statement about what the owner sees for each device (FR-105): the server's `DeviceStateView`
   * over its store. Only while the server is running.
   */
  deviceStates(description: string, holds: (states: readonly DeviceState[]) => boolean): void;
  /**
   * A statement about the status the device last reported to its user (FR-107), or null when it has
   * reported none.
   */
  shownStatus(
    device: DeviceId,
    description: string,
    holds: (status: ShownStatus | null) => boolean,
  ): void;
}

/** A status the device reported to its user through its status sink (FR-107). */
export type ShownStatus = Extract<
  ReturnType<ScriptedRun["userMessages"]>[number],
  { readonly kind: "status" }
>;

export interface WorldOptions {
  readonly seed?: number;
  readonly devices?: readonly DeviceId[];
  /**
   * Devices the run names but the baseline leaves unpaired and never started, for a newly paired
   * device (`startDevice`) or the target of a clone (`cloneDevice`). Only with `baseline`.
   */
  readonly spares?: readonly DeviceId[];
  /**
   * Starts from the spec's baseline: epoch E1, head 100, every device synced, and F at R1 holding
   * C1. Defaults to false, an empty world. The `scenario()` helper turns it on.
   */
  readonly baseline?: boolean;
  /** What every merge double does: merges and validations scripted per path and content. */
  readonly merge?: MergeScript;
  /** The server's merge double, when it answers differently from the devices' (SP-068). */
  readonly serverMerge?: MergeScript;
  /** The path policy every machine shares, such as the paths it rejects (SP-078). */
  readonly paths?: NonNullable<ScriptedRunOptions["paths"]>;
  /**
   * The server's own path policy, when only the server applies a rule, such as `.trash/` outside
   * the synced set while the devices do not know it (SP-247). Defaults to `paths`.
   */
  readonly serverPaths?: NonNullable<ScriptedRunOptions["serverPaths"]>;
  /** A device's own path policy, by device. Each defaults to `paths`. */
  readonly devicePaths?: NonNullable<ScriptedRunOptions["devicePaths"]>;
  /** Fault types registered with the run, each disabled unless enabled there (SP-002). */
  readonly faults?: NonNullable<ScriptedRunOptions["faults"]>;
  /**
   * The run's protocol versions, as the N-1 scenarios register the synthetic version 0
   * (`versionZero`). Defaults to the shipped version 1 alone.
   */
  readonly protocol?: NonNullable<ScriptedRunOptions["protocol"]>;
  /** The server's device-state interval, so its timer evaluates the device flags (FR-106). */
  readonly deviceStateIntervalMs?: number;
  /** Every conflict-copy path candidate is occupied from the start (SP-347). Defaults to false. */
  readonly copyPathsOccupied?: boolean;
  /**
   * The kernel's safety net on the events one settle may run, for a scenario whose one settle is
   * far longer than any other, such as a first sync of 200,000 files (SP-059). Defaults to the
   * kernel's own.
   */
  readonly maxStepsPerDrive?: number;
  /** Replaces a real machine, for a test of the world itself. Never set by a scenario. */
  readonly serverMachine?: ServerMachine;
  readonly deviceMachine?: DeviceMachine;
  /**
   * A planted fault (simulation-kernel section 6): its wrappers around the machines or doubles, and
   * the seed, devices, fault types and merge scripts of its schedule. Only with `baseline: false`,
   * because a fault's schedule starts from an empty world.
   */
  readonly planted?: PlantedFaultId;
  /** Set by the `scenario()` helper to run a part in a fresh world. */
  readonly runPart?: (name: string, body: (world: World) => void) => void;
}

/** A planted fault's run options, which replace the world's own where both are given. */
function plantedOptions(options: WorldOptions): ScriptedRunOptions {
  if (options.planted === undefined) return {};
  if (options.baseline === true) {
    throw new RangeError("a planted fault's schedule starts from an empty world, not the baseline");
  }
  const fault = plantedFault(options.planted);
  return plantedRunOptions(fault, fault.schedule);
}

/** What a scenario did with its world, for the `scenario()` helper to judge (rules T8, T9). */
export class WorldRecord {
  actions = 0;
  assertions = 0;
  /** A `world.expect` assertion ran before any world action. */
  assertedBeforeAction = false;
  /** Expectations opened with `world.expect.x()` and never finished with a matcher. */
  openExpectations = 0;
  readonly declared = new Set<ViolationKind>();
  /** Every `world.expect` assertion that failed, whether or not the body let the failure through. */
  readonly failedAssertions: string[] = [];

  get touched(): boolean {
    return this.actions > 0 || this.assertions > 0 || this.declared.size > 0;
  }
}

function same(actual: unknown, expected: unknown): boolean {
  return Object.is(actual, expected);
}

export class World {
  readonly server: ServerHandle;
  readonly owner: OwnerHandle;
  readonly network: NetworkHandle;
  readonly expect: WorldExpect;
  readonly record = new WorldRecord();
  readonly run: ScriptedRun;
  /** The spec's baseline this world started from, or null for an empty world. */
  readonly baseline: Baseline | null;
  readonly #devices = new Map<DeviceId, DeviceHandle>();
  readonly #runPart: WorldOptions["runPart"];

  constructor(options: WorldOptions = {}) {
    const spares = options.spares ?? [];
    if (spares.length > 0 && options.baseline !== true) {
      throw new RangeError("spare devices need the baseline, which leaves them unstarted");
    }
    const paired = options.devices ?? (spares.length > 0 ? ["A", "B"] : undefined);
    this.run = new ScriptedRun({
      ...(options.seed === undefined ? {} : { seed: options.seed }),
      ...(paired === undefined ? {} : { devices: [...paired, ...spares] }),
      ...(options.serverMachine === undefined ? {} : { serverMachine: options.serverMachine }),
      ...(options.deviceMachine === undefined ? {} : { deviceMachine: options.deviceMachine }),
      ...(options.merge === undefined ? {} : { merge: options.merge }),
      ...(options.serverMerge === undefined ? {} : { serverMerge: options.serverMerge }),
      ...(options.paths === undefined ? {} : { paths: options.paths }),
      ...(options.serverPaths === undefined ? {} : { serverPaths: options.serverPaths }),
      ...(options.devicePaths === undefined ? {} : { devicePaths: options.devicePaths }),
      ...(options.faults === undefined ? {} : { faults: options.faults }),
      ...(options.protocol === undefined ? {} : { protocol: options.protocol }),
      ...(options.deviceStateIntervalMs === undefined
        ? {}
        : { deviceStateIntervalMs: options.deviceStateIntervalMs }),
      ...(options.copyPathsOccupied === undefined
        ? {}
        : { copyPathsOccupied: options.copyPathsOccupied }),
      ...(options.maxStepsPerDrive === undefined
        ? {}
        : { maxStepsPerDrive: options.maxStepsPerDrive }),
      ...(options.baseline === true ? { deferDeviceStart: true } : {}),
      ...plantedOptions(options),
    });
    // Seeding is the harness's setup, not the scenario's action, so it is not counted as one (T8).
    this.baseline =
      options.baseline === true
        ? seedBaseline(
            this.run,
            this.run.devices.filter((device) => !spares.includes(device)),
          )
        : null;
    this.#runPart = options.runPart;
    this.server = this.#serverHandle();
    this.owner = {
      decide: (action, target) =>
        this.#act({ kind: "owner-action", action, ...(target === undefined ? {} : { target }) }),
    };
    this.network = {
      fault: (selector, fault) => this.#act({ kind: "network-fault", selector, fault }),
    };
    for (const name of this.run.devices) this.#devices.set(name, this.#deviceHandle(name));
    this.expect = this.#buildExpect();
  }

  /** Device A of the spec's baseline. */
  get deviceA(): DeviceHandle {
    return this.device("A");
  }

  /** Device B of the spec's baseline. */
  get deviceB(): DeviceHandle {
    return this.device("B");
  }

  device(name: DeviceId): DeviceHandle {
    const handle = this.#devices.get(name);
    if (handle === undefined) throw new RangeError(`this world has no device ${name}`);
    return handle;
  }

  /**
   * Runs until nothing more can happen without a further action.
   *
   * While any node is down the kernel's settle stops as soon as only timers are left, because a
   * crashed node may be what the others wait for. A running device that owes the server a retry is
   * not waiting for a crashed device: with the server up it sends the request again by itself when
   * its retry timer fires (FR-043), as after a reply timer that expired on a slow answer (FR-145,
   * SP-103). So that retry is work still due: the settle lets the wait pass and goes on. It waits
   * for at most `RETRIES_AWAITED` retry timers of one device, so a request that is never answered
   * in time still ends the settle, with the device still owing it.
   */
  settle(): void {
    this.#act({ kind: "settle" });
    const waited = new Map<DeviceId, Set<number>>();
    while (this.#retryAwaited(waited)) {
      this.#act({ kind: "advance", ms: RETRY_WAIT_STEP_MS });
      this.#act({ kind: "settle" });
    }
  }

  /**
   * Whether a running device owes the server a retry that this settle still waits for: its store
   * records a request with no answer, its retry timer is running, the server is up and nothing
   * else is on its way. Read from the store and the driver, never from the device machine's word.
   */
  #retryAwaited(waited: Map<DeviceId, Set<number>>): boolean {
    const driver = this.run.driver;
    if (this.run.halted || !driver.isUp(SERVER_NODE) || driver.pendingWork > 0) return false;
    let awaited = false;
    for (const device of this.run.devices) {
      if (!driver.isUp(device)) continue;
      const timer = driver.armedTimer(device, "retry");
      if (timer === null || (this.run.syncStateOf(device)?.outstanding ?? null) === null) continue;
      const timers = waited.get(device) ?? new Set<number>();
      if (!timers.has(timer) && timers.size >= RETRIES_AWAITED) continue;
      waited.set(device, timers.add(timer));
      awaited = true;
    }
    return awaited;
  }

  /** Runs until the condition holds, or until nothing more can happen. */
  settleUntil(condition: ScriptedCondition): void {
    this.#act({ kind: "settle-until", condition });
  }

  /** Lets this much virtual time pass. */
  advance(ms: number): void {
    this.#act({ kind: "advance", ms });
  }

  /** A web, API or disk-watcher change reaches the server, as the workload issues it. */
  serverOriginChange(
    change: ServerOriginChange,
    evidence: { readonly content?: Uint8Array; readonly toPath?: VaultPath } = {},
  ): void {
    this.#act({ kind: "server-origin-change", change, ...evidence });
  }

  /** The device loses its store (`device-state-loss`). Its vault stays. */
  wipeDevice(device: DeviceId): void {
    this.#act({ kind: "wipe-device", device });
  }

  /**
   * The device goes down and loses only this logical store of its store, such as its queue; the
   * other logical stores keep their data (partial `device-state-loss`, FR-063). Its vault stays.
   */
  loseDeviceStorePart(
    device: DeviceId,
    store: Extract<ScriptedStep, { kind: "lose-device-store-part" }>["store"],
  ): void {
    this.#act({ kind: "lose-device-store-part", device, store });
  }

  /** A newly paired device starts for the first time, holding nothing but its token. */
  startDevice(device: DeviceId): void {
    this.#act({ kind: "start-device", device });
  }

  /**
   * The source's store, vault and token are copied onto a spare that has never started, which then
   * starts (`device-clone`). The source keeps running.
   */
  cloneDevice(source: DeviceId, target: DeviceId): void {
    this.#act({ kind: "clone-device", source, target });
  }

  /** A backup of the device's store is taken now, under this label. */
  saveDeviceStore(device: DeviceId, label: string): void {
    this.#act({ kind: "save-device-store", device, label });
  }

  /** The device, which must be down, gets back the store saved under this label. Its vault stays. */
  restoreDeviceStore(device: DeviceId, label: string): void {
    this.#act({ kind: "restore-device-store", device, label });
  }

  /**
   * The user pairs the device, which must be down, again: a token for a new device identity, and no
   * store. Its vault stays, so its first sync reconciles what the vault holds.
   */
  pairAgain(device: DeviceId): void {
    this.#act({ kind: "pair-again", device });
  }

  /** The server comes back from an older copy of its store, at this journal head. */
  rollbackServer(toSeq: Seq): void {
    this.#act({ kind: "rollback-server", toSeq });
  }

  /**
   * The server goes down and the operator restores its state, plain files included, at this head of
   * its current history (FR-077). With `evidence: "kept"` the evidence of the last state served
   * stays where it was, so startup finds the journal behind it (SP-157). With `"lost"` the evidence
   * comes back with the state, so only a device's history check can notice (SP-160).
   */
  restoreServer(toSeq: Seq, evidence: "kept" | "lost"): void {
    this.#act({ kind: "restore-server", toSeq, evidence: evidence === "kept" });
  }

  /** Applies each step of a scripted schedule, such as a planted fault's, as world actions. */
  runSteps(steps: readonly ScriptedStep[]): void {
    for (const step of steps) this.#act(step);
  }

  /** Runs a separately judged part of the scenario in a fresh world. */
  part(name: string, body: (world: World) => void): void {
    if (this.#runPart === undefined) throw new RangeError("a part runs only inside scenario()");
    this.#runPart(name, body);
  }

  /**
   * The operation ID behind a label: `O1` is the first operation any device sent, `O2` the next, as
   * the ledger saw them. Any other label is taken as an operation ID itself.
   */
  operation(label: string): OperationId {
    return this.#operation(label);
  }

  /** The status the device last reported to its user (FR-107), or null when it has reported none. */
  shownStatus(device: DeviceId): ShownStatus | null {
    const shown = this.run
      .userMessages(device)
      .filter((record): record is ShownStatus => record.kind === "status");
    return shown[shown.length - 1] ?? null;
  }

  /** The current true state. */
  truth(): TrueState {
    return this.run.truth();
  }

  #act(step: ScriptedStep): void {
    this.record.actions += 1;
    this.run.apply(step);
  }

  #nodeHandle(node: NodeId): NodeHandle {
    return {
      crashAt: (point, options = {}) => this.#act({ kind: "arm-crash", node, point, ...options }),
      crash: (outbound) =>
        this.#act({ kind: "crash", node, ...(outbound === undefined ? {} : { outbound }) }),
      restart: () => this.#act({ kind: "restart", node }),
    };
  }

  #serverHandle(): ServerHandle {
    const seed = (method: string, args: readonly unknown[]) =>
      this.#act({ kind: "seed", target: { double: "server-store" }, method, args });
    const retention = (method: string, args: readonly unknown[]) =>
      this.#act({ kind: "seed", target: { double: "retention" }, method, args });
    return {
      ...this.#nodeHandle(SERVER_NODE),
      setQuota: (bytes) => seed("setQuota", [SCRIPTED_VAULT, bytes]),
      failPlainFile: (times = 1) => seed("failPlainFile", ["io", { times }]),
      runRetention: (floor) => {
        if (floor !== undefined) retention("proposeFloor", [SCRIPTED_VAULT, floor as Seq]);
        retention("runMaintenance", [SCRIPTED_VAULT]);
      },
      retainAsBase: (content, seq) =>
        retention("addContent", [
          SCRIPTED_VAULT,
          { hash: contentHash(content), role: "base", seq: seq as Seq },
        ]),
      holdDeletesOf: (file, holdId) =>
        this.#act({
          kind: "seed",
          target: { double: "guard" },
          method: "holdDeletesOf",
          args: [file, holdId],
        }),
      writePlainFile: (at, content) =>
        seed("userWrite", [SCRIPTED_VAULT, at as VaultPath, contentBytes(content)]),
      removePlainFile: (at) => seed("userRemove", [SCRIPTED_VAULT, at as VaultPath]),
      landEditAfterCheck: (at, content) =>
        seed("landEditAfterCheck", [SCRIPTED_VAULT, at as VaultPath, contentBytes(content)]),
      revokeToken: (device) => this.#authSeed("revoke", device),
      reinstateToken: (device) => this.#authSeed("reinstate", device),
      replaceSecret: () => seed("replaceSecret", []),
      restoreOlderState: (toSeq, evidence) =>
        this.#act({
          kind: "server-state",
          change: { kind: "restore-older-journal", toSeq, evidence },
        }),
      beginRebuildJournal: () =>
        this.#act({ kind: "server-state", change: { kind: "begin-rebuild-journal" } }),
      finishRebuildJournal: () =>
        this.#act({ kind: "server-state", change: { kind: "finish-rebuild-journal" } }),
      storageProblem: (problem) =>
        this.#act({
          kind: "seed",
          target: { double: "restore-evidence" },
          method: "reportProblem",
          args: [problem],
        }),
      copyPathsOccupied: (occupied) => this.#act({ kind: "copy-paths-occupied", occupied }),
    };
  }

  /** Scripts the auth double about the token in a device's keychain. */
  #authSeed(method: "revoke" | "reinstate", device: DeviceId): void {
    const token = this.run.tokenOf(device);
    if (token === null) throw new RangeError(`device ${device} holds no token`);
    this.#act({ kind: "seed", target: { double: "auth" }, method, args: [token] });
  }

  #deviceHandle(device: DeviceId): DeviceHandle {
    const path = (value: string) => value as VaultPath;
    return {
      name: device,
      ...this.#nodeHandle(device),
      edit: (at, content) =>
        this.#act({
          kind: "save",
          device,
          path: path(at),
          content: contentBytes(content),
          derived: "local",
        }),
      create: (at, content) =>
        this.#act({
          kind: "save",
          device,
          path: path(at),
          content: contentBytes(content),
          derived: "none",
        }),
      remove: (at) => this.#act({ kind: "delete", device, path: path(at) }),
      move: (fromPath, toPath) =>
        this.#act({ kind: "move", device, fromPath: path(fromPath), toPath: path(toPath) }),
      moveFolder: (fromPath, toPath) =>
        this.#act({
          kind: "move",
          device,
          fromPath: path(fromPath),
          toPath: path(toPath),
          folder: true,
        }),
      scriptFolderMove: (members) =>
        this.#act({
          kind: "scripted-folder-move",
          device,
          members: members.map(([fromPath, toPath]) => ({
            fromPath: path(fromPath),
            toPath: path(toPath),
          })),
        }),
      evict: (at) => this.#act({ kind: "evict", device, path: path(at) }),
      changeUnseen: (at, content) =>
        this.#act({
          kind: "seed",
          target: { double: "device-vault", device },
          method: "seedFile",
          args: [path(at), contentBytes(content)],
        }),
      resumeSync: () => this.#act({ kind: "app-state", device, state: "network-regained" }),
      appState: (state) => this.#act({ kind: "app-state", device, state }),
      hintChannel: (state) => this.#act({ kind: "hint-channel", device, state }),
      selectiveSync: (excludedFolders) =>
        this.#act({ kind: "selective-sync", device, excludedFolders: excludedFolders.map(path) }),
      fileLimit: (maxFileSize) => this.#act({ kind: "device-file-limit", device, maxFileSize }),
      unrepresentable: (paths) =>
        this.#act({ kind: "device-unrepresentable", device, paths: paths.map(path) }),
      protocolVersions: (versions) =>
        this.#act({ kind: "device-protocol-versions", device, versions: [...versions] }),
    };
  }

  // Assertions.

  /** A failed assertion is recorded first, so a body that catches it cannot hide it (rule T8). */
  #fail(message: string): never {
    this.record.failedAssertions.push(message);
    throw new AssertionError({ message });
  }

  /** Records one assertion, which rule T8 needs to come after an action. */
  #assertion(): void {
    this.record.assertions += 1;
    if (this.record.actions === 0) this.record.assertedBeforeAction = true;
  }

  /** Opens an expectation that counts as an assertion only when a matcher finishes it. */
  #expectation<M extends object>(matchers: (finish: () => void) => M): M {
    this.record.openExpectations += 1;
    let finished = false;
    return matchers(() => {
      if (!finished) {
        finished = true;
        this.record.openExpectations -= 1;
      }
      this.#assertion();
    });
  }

  #count(description: string, read: () => readonly unknown[]): CountExpectation {
    return this.#expectation((finish) => ({
      toHaveLength: (expected: number) => {
        finish();
        const actual = read().length;
        if (actual !== expected) this.#fail(`expected ${expected} ${description}, found ${actual}`);
      },
    }));
  }

  #value<T>(description: string, read: () => T): ValueExpectation<T> {
    return this.#expectation((finish) => ({
      toBe: (expected: T) => {
        finish();
        const actual = read();
        if (!same(actual, expected)) {
          this.#fail(`expected ${description} to be ${String(expected)}, found ${String(actual)}`);
        }
      },
    }));
  }

  #file(description: string, read: () => ContentHash | null): FileExpectation {
    return this.#expectation((finish) => ({
      toHold: (content: Content) => {
        finish();
        const expected = contentHash(content);
        const actual = read();
        if (actual !== expected) {
          this.#fail(`expected ${description} to hold ${expected}, found ${String(actual)}`);
        }
      },
      toBeAbsent: () => {
        finish();
        const actual = read();
        if (actual !== null) this.#fail(`expected ${description} to be absent, found ${actual}`);
      },
    }));
  }

  /** `O1` is the first operation any device sent, `O2` the next, as the ledger saw them. */
  #operation(label: string): OperationId {
    const match = /^O([1-9][0-9]*)$/.exec(label);
    if (match === null) return label as OperationId;
    const sent = this.run.ledger.log.sent[Number.parseInt(match[1] as string, 10) - 1];
    if (sent === undefined) this.#fail(`no operation ${label} has been sent`);
    return sent.operationId;
  }

  #recordedOutcome(label: string): Outcome | null {
    const operationId = this.#operation(label);
    const record = this.run
      .truth()
      .server.operationRecords.find((candidate) => candidate.operationId === operationId);
    return record?.outcome ?? null;
  }

  #buildExpect(): WorldExpect {
    return {
      violation: (invariant) => {
        this.record.declared.add(invariant);
        this.run.haltOn(invariant);
      },
      outcome: (operation, outcome) => {
        this.#assertion();
        const actual = this.#recordedOutcome(operation);
        if (actual !== outcome) {
          this.#fail(`expected ${operation} to be recorded as ${outcome}, found ${String(actual)}`);
        }
      },
      noOutcome: (operation) => {
        this.#assertion();
        const actual = this.#recordedOutcome(operation);
        if (actual !== null) this.#fail(`expected no outcome for ${operation}, found ${actual}`);
      },
      revisionsHolding: (content) => {
        const hash = contentHash(content);
        return this.#count(`revisions holding ${hash}`, () =>
          this.truth().server.revisions.filter((revision) => revision.contentHash === hash),
        );
      },
      journal: () => this.#count("journal entries", () => this.truth().server.journal),
      head: () => this.#value("the journal head", () => this.run.head() as bigint),
      serverFile: (path) =>
        this.#file(`the server's live file at ${path}`, () => this.#liveHash(path)),
      plainFile: (path) =>
        this.#file(`the server's plain file at ${path}`, () => this.#plainHash(path)),
      deviceFile: (device, path) =>
        this.#file(`device ${device}'s file at ${path}`, () => {
          const bytes = this.run.localBytes(device, path as VaultPath);
          return bytes === null ? null : sha256ContentHash(bytes);
        }),
      queue: (device) =>
        this.#count(`operations queued on device ${device}`, () => this.#trueDevice(device).queue),
      cursor: (device) =>
        this.#value(`device ${device}'s cursor`, () => this.run.cursorOf(device) as bigint | null),
      crashReached: (point) => {
        this.#assertion();
        if (!this.run.driver.reachedCrashPoints.includes(point)) {
          this.#fail(`the run never reached crash point ${point}`);
        }
      },
      nodeDown: (node) => {
        this.#assertion();
        if (this.run.driver.isUp(node))
          this.#fail(`expected ${node} to be crashed, but it is running`);
      },
      nodeUp: (node) => {
        this.#assertion();
        if (!this.run.driver.isUp(node))
          this.#fail(`expected ${node} to be running, but it is crashed`);
      },
      acknowledged: (operation) => {
        this.#assertion();
        const operationId = this.#operation(operation);
        const acknowledged = this.run.ledger.log.acknowledgements.some(
          (ack) => ack.operationId === operationId && isValidAcknowledgement(ack),
        );
        if (!acknowledged) this.#fail(`the ledger recorded no acknowledgement of ${operation}`);
      },
      that: (description, holds) => {
        this.#assertion();
        if (!holds(this.truth(), this.run.ledger)) this.#fail(`expected ${description}`);
      },
      wire: (description, holds) => {
        this.#assertion();
        if (!holds(this.run.wire)) this.#fail(`expected ${description}`);
      },
      capabilities: (description, holds) => {
        this.#assertion();
        if (!holds(this.run.capabilitiesWire)) this.#fail(`expected ${description}`);
      },
      ownerAlerted: (kind) => {
        this.#assertion();
        if (!this.run.ownerAlerts().some((alert) => alert.kind === kind)) {
          this.#fail(`expected an owner alert of kind ${kind}`);
        }
      },
      userNotified: (device, code, reason) => {
        this.#assertion();
        const shown = this.run
          .userMessages(device)
          .some(
            (record) =>
              record.kind === "notify" &&
              record.code === code &&
              (reason === undefined || record.detail.reason === reason),
          );
        if (!shown) {
          this.#fail(`expected device ${device} to show ${code}${reason ? ` (${reason})` : ""}`);
        }
      },
      deviceStates: (description, holds) => {
        this.#assertion();
        if (!holds(this.run.deviceStates())) this.#fail(`expected ${description}`);
      },
      shownStatus: (device, description, holds) => {
        this.#assertion();
        if (!holds(this.shownStatus(device))) this.#fail(`expected ${description}`);
      },
    };
  }

  #trueDevice(device: DeviceId): TrueState["devices"][number] {
    const found = this.truth().devices.find((candidate) => candidate.device === device);
    if (found === undefined) throw new RangeError(`this world has no device ${device}`);
    return found;
  }

  #liveHash(path: string): ContentHash | null {
    const latest = new Map<string, TrueState["server"]["revisions"][number]>();
    for (const revision of this.truth().server.revisions) {
      const known = latest.get(revision.file);
      if (known === undefined || revision.ordinal > known.ordinal) {
        latest.set(revision.file, revision);
      }
    }
    for (const revision of latest.values()) {
      if (revision.path === path && revision.state === "live") return revision.contentHash;
    }
    return null;
  }

  #plainHash(path: string): ContentHash | null {
    for (const file of this.truth().server.plainFiles) {
      if (file.path === path) return file.kind === "file" ? file.contentHash : null;
    }
    return null;
  }

  /** Ends the run: heal, settle and every invariant, unless a declared violation stopped it. */
  finish(): RunResult {
    return this.run.finish();
  }
}
