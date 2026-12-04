/**
 * Scripted runs: the real cores, doubles, driver and ghost ledger, driven by a schedule of explicit
 * steps (simulation-kernel sections 1, 3 and 11).
 *
 * A run has one path through it whoever drives it. `runScripted` applies a whole schedule, and the
 * scenario world applies the same steps one at a time, so a world's decision log replays exactly.
 *
 * Every invariant except INV-9 is judged here, against true state. The mid-run clauses are checked
 * after every event that could change them, and all of them again at quiescence. INV-9 compares two
 * runs, and T186 adds the twin.
 */

import type { AppState, DeviceConfig, DeviceInput, UserChoice } from "@obsidockd/device-core";
import {
  cloneDeviceTables,
  type DeviceLogicalStore,
  type DeviceStoreDisk,
  InMemoryDeviceIdentity,
  InMemoryDeviceStore,
  LocalVaultDouble,
  RecordingHeldItemChoices,
  RecordingStatusSink,
  ScriptedDeviceCapabilities,
  Sha256ContentHasher,
  type VaultUserAction,
} from "@obsidockd/device-core/testing";
import {
  type Binding,
  type ContentHash,
  type CryptoPort,
  type DeviceId,
  type DeviceTransaction,
  defaultVersionRegistry,
  type EpochId,
  type FileId,
  type Hint,
  type HoldId,
  INT63_MAX,
  type IntentResult,
  type MachineConfig,
  type MergeInput,
  type MergePolicy,
  type MergeResult,
  type OperationId,
  operationIdFromBytes,
  type QueueItem,
  type Request,
  type Response,
  type RevisionId,
  type Seq,
  sha256,
  sha256ContentHash,
  toSafeCount,
  utf8Encode,
  type ValidationResult,
  type VaultId,
  type VaultIntent,
  type VaultPath,
  type VersionRegistry,
} from "@obsidockd/protocol";
import {
  FixedSecretCrypto,
  RevisionSuffixCopyPath,
  ScriptedMergePolicy,
  type ScriptedMergePolicyOptions,
  ScriptedPathPolicy,
  type ScriptedPathPolicyOptions,
  type SinkRecord,
} from "@obsidockd/protocol/testing";
import type {
  CommitTransaction,
  DeleteGuardPort,
  DeleteRequest,
  DeviceState,
  OwnerActionKind,
  OwnerAlert,
  PlainFileStep,
  Revision,
  ServerMachineConfig,
  ServerOriginChange,
} from "@obsidockd/server-core";
import {
  AcceptAllAuth,
  beginRebuildJournal,
  type CommitResult,
  type DeleteAnswer,
  deviceStateOf,
  finishRebuildJournal,
  InMemoryServerStore,
  RecordingAlertSink,
  ScriptedDeleteGuard,
  ScriptedRestoreEvidence,
  ScriptedRetention,
  type ServerStoreDisk,
} from "@obsidockd/server-core/testing";
import { type CapabilitiesWireRecord, capabilitiesRecord } from "./capabilities-wire.js";
import type { CrashPointId } from "./crash-points.js";
import {
  CRASH_BOUNDARIES,
  type CrashBoundary,
  type CrashPhase,
  type DeviceMachine,
  type DevicePorts,
  type DriverObserver,
  DriverUsageError,
  EffectDriver,
  type ServerMachine,
  type ServerPorts,
} from "./driver.js";
import { faultPlanOf, faultSetupFromPlan } from "./faults/catalogue.js";
import type { FaultId, FaultPlan, FaultRegistration, FaultSetup } from "./faults/registry.js";
import {
  type RestartSequenceSource,
  reachableLostSequences,
  type ServerStateChange,
  type ServerStateHooks,
} from "./faults/restore-faults.js";
import {
  type CapabilityCause,
  type FileLimitCause,
  GhostLedger,
  type RollbackHolder,
  type SelectiveSyncCause,
} from "./ghost/ledger.js";
import {
  checkRunInvariants,
  type InvariantFinding,
  type InvariantId,
  type LocalRemoval,
  type TrueState,
} from "./invariants/index.js";
import { CheckpointMemo, type Memo, NO_MEMO } from "./memo.js";
import { LineMergePolicy } from "./models/line-merge.js";
import { RetentionModel } from "./models/retention-model.js";
import { SwitchableCopyPath } from "./models/switchable-copy-path.js";
import { ThresholdDeleteGuard } from "./models/threshold-guard.js";
import {
  type DeviceWire,
  liveConnectionId,
  type MessageFault,
  type MessageSelector,
  type NodeId,
  type OutboundFate,
  SERVER_NODE,
} from "./network.js";
import { LedgerObserver } from "./observe.js";
import type { FaultCatalogue } from "./profiles.js";
import { placeSeededCreates, type SeededCreate } from "./seed-vault.js";
import { tablesBefore } from "./store-view.js";
import { TableHistory } from "./table-history.js";
import { transitStep } from "./transit.js";
import {
  blobBytes,
  CountingMap,
  EMPTY_CONTENT_HASH,
  localHash,
  newDeviceDisk,
  newServerDisk,
  newVaultDisk,
  noteReplacedTable,
  readTrueDevice,
  readTrueServer,
  retainedRevisionFacts,
  SCRIPTED_VAULT,
  serverHead,
  trueBlob,
  type VaultDisk,
} from "./truth.js";
import { twinDivergence, withTwinClock } from "./twin.js";
import { fullVaultBefore, recordedVaultBefore, type VaultBefore } from "./vault-view.js";

/** The one vault of a scripted run. */
export { SCRIPTED_VAULT } from "./truth.js";

// The run's public shapes (simulation-kernel section 1).

export const PROFILE_IDS = [
  "mixed",
  "crash-heavy",
  "recovery",
  "restore",
  "high-sequence",
  "mixed-version",
] as const;

/**
 * The opt-in profile whose users also answer choices at random points of the device's work (section 3,
 * "User choices"). No seed picks it, so it is not one of `PROFILE_IDS`.
 */
export const CHOICE_PROFILE = "user-choices";

/** The profile of a random run, or `scripted` for a run that follows a schedule. */
export type ProfileId = (typeof PROFILE_IDS)[number] | typeof CHOICE_PROFILE | "scripted";

/** The work of a device that `advance-until-busy` waits for. */
export const DEVICE_WORK = [
  "any",
  "page",
  "record",
  "fetch",
  "upload",
  "intent",
  "request",
  "reconcile",
] as const;
export type DeviceWork = (typeof DEVICE_WORK)[number];

export const PLANTED_FAULT_IDS = [
  "skip-journal-entry",
  "ack-before-flush",
  "missing-becomes-delete",
  "accept-invalid-merge",
  "ignore-operation-record",
  "reuse-sequence",
  "clear-on-timeout",
  "record-rejected-nonce",
  "order-by-device-time",
  "discard-device-version",
  "base-from-move-result",
  "stale-base-revive",
  "unserialised-owner-action",
  "lose-latest-on-recovery",
  "seen-not-durable",
  "ignore-history-check",
] as const;
export type PlantedFaultId = (typeof PLANTED_FAULT_IDS)[number];

export type ClockProfile = "steady" | "skewed";

export interface RunConfig {
  /** Unsigned 32-bit. */
  readonly seed: number;
  readonly profile: ProfileId;
  /** Registered, and disabled unless enabled here. */
  readonly extraFaults?: readonly FaultRegistration[];
  readonly enabledFaults?: readonly FaultId[];
  /** Used only by planted-fault tests. */
  readonly planted?: PlantedFaultId;
  readonly clockProfile?: ClockProfile;
  readonly captureTrace?: boolean;
}

/** What a violation can name: an invariant, or a random run that never settled. */
export type ViolationKind = InvariantId | "no-quiescence";

export interface Violation {
  readonly invariant: ViolationKind;
  /** The number of events dispatched when it was first seen. */
  readonly step: number;
  readonly message: string;
}

export type CoverageCounts = Readonly<Record<string, number>>;

export interface RunResult {
  readonly seed: number;
  readonly profile: ProfileId;
  /** Failed when any invariant was violated, or when a scripted step never happened. */
  readonly status: "passed" | "failed";
  readonly violations: readonly Violation[];
  /** Crashes and network faults the schedule armed that never fired (section 7). */
  readonly unfiredScript: readonly string[];
  readonly traceDigest: string;
  readonly finalStateDigest: string;
  readonly steps: number;
  readonly coverage: CoverageCounts;
  /** Written when a run fails. */
  readonly decisionLog?: ScriptedSchedule;
}

// Schedules.

/** A boundary a script states for a crash point that has none built in. */
export interface ScriptedBoundary {
  readonly phase: CrashPhase;
  readonly kind: string;
  /** Crashes at this matching occurrence, counted from 1. */
  readonly occurrence?: number;
}

export type ScriptedSelector = Omit<MessageSelector, "where">;

/** A settling condition. It is data, so a schedule stays a plain value. */
export type ScriptedCondition =
  | { readonly kind: "node-down"; readonly node: NodeId }
  | { readonly kind: "node-up"; readonly node: NodeId }
  | { readonly kind: "crash-point"; readonly point: CrashPointId }
  | { readonly kind: "journal-head"; readonly seq: bigint }
  /**
   * The `nth` message of this kind, counted from 1 and from the start of the settle, has crossed
   * the wire in this way: a device sent a request, the server sent a response to a device, or a
   * response reached a device.
   */
  | {
      readonly kind: "wire";
      readonly event: WireRecord["event"];
      readonly device: DeviceId;
      readonly message: string;
      readonly nth?: number;
    };

/** The double a seeding step acts on. Seeding is part of the schedule, so a seeded run replays. */
export type SeedTarget =
  | { readonly double: "server-store" }
  | { readonly double: "retention" }
  | { readonly double: "auth" }
  | { readonly double: "guard" }
  | { readonly double: "device-store"; readonly device: DeviceId }
  | { readonly double: "device-vault"; readonly device: DeviceId }
  /** The restore evidence, kept apart from the database, which reports volume problems. */
  | { readonly double: "restore-evidence" };

/** A step a `seed-batch` may hold: the seeding steps, and nothing a machine or user does. */
export type SeedBatchStep = Extract<
  ScriptedStep,
  {
    readonly kind: "seed" | "seed-server-commit" | "seed-device-commit" | "seed-server-creates";
  }
>;

export type ScriptedStep =
  /** Seeds a starting state through one method of a double. */
  | {
      readonly kind: "seed";
      readonly target: SeedTarget;
      readonly method: string;
      readonly args: readonly unknown[];
    }
  /** Commits a seeded starting state to the server, seen by the ledger like any other commit. */
  | { readonly kind: "seed-server-commit"; readonly transaction: CommitTransaction }
  /** Commits a seeded starting state to a device's store. */
  | {
      readonly kind: "seed-device-commit";
      readonly device: DeviceId;
      readonly transaction: DeviceTransaction;
    }
  /**
   * Several seeding steps applied as one step of the schedule, each exactly as it would be on its
   * own, with the invariants checked once after the last. A large seeded starting state (SP-059,
   * SP-149, SP-248) then costs one checkpoint, not one per file.
   */
  | { readonly kind: "seed-batch"; readonly steps: readonly SeedBatchStep[] }
  /**
   * Seeded creates of new files, each placed on the server exactly as storing its content,
   * committing it and writing its plain file one after another would leave the store, in one write
   * (`seed-vault.ts`). The ledger sees each commit and plain-file write as it would on its own.
   */
  | { readonly kind: "seed-server-creates"; readonly creates: readonly SeededCreate[] }
  /** The simulated user saves a file. `derived` says whether it continues the local content. */
  | {
      readonly kind: "save";
      readonly device: DeviceId;
      readonly path: VaultPath;
      readonly content: Uint8Array;
      readonly derived: "local" | "none";
    }
  | { readonly kind: "delete"; readonly device: DeviceId; readonly path: VaultPath }
  | {
      readonly kind: "move";
      readonly device: DeviceId;
      readonly fromPath: VaultPath;
      readonly toPath: VaultPath;
      /** The user renames a folder, moving every file under it. */
      readonly folder?: boolean;
    }
  /**
   * The user moves files as one folder move that sends each member to a target the script chooses,
   * such as a swap of two paths, which no single vault rename produces (SP-104). Only while the
   * device is down: the files move in its vault, the ledger records each member's move as the user's
   * own, and the folder move is put in the device's durable queue as recording a folder rename would
   * put it there, so the device sends it once it is back.
   */
  | {
      readonly kind: "scripted-folder-move";
      readonly device: DeviceId;
      readonly members: readonly { readonly fromPath: VaultPath; readonly toPath: VaultPath }[];
    }
  /** The file disappears with no vault event, as with cloud eviction. */
  | { readonly kind: "evict"; readonly device: DeviceId; readonly path: VaultPath }
  /**
   * The simulated owner makes a decision. Only an owner action issued here counts as one (G7). The
   * target says what the decision covers (G9): the revision `restore-file` brings back, the
   * sequence for `restore-vault`, the undo point for `undo-vault-restore`, the path for
   * `use-disk-version`.
   */
  | {
      readonly kind: "owner-action";
      readonly action: OwnerActionKind;
      readonly target?: string | null;
      /**
       * `restore-file` only: the revision the owner saw as the file's current one (FR-038). Left
       * out, the kernel names the file's current revision when the step runs, from its own truth;
       * `null` sends a restore that names no base.
       */
      readonly base?: RevisionId | null;
      /**
       * `restore-vault` only: the vault's head the owner saw when choosing the restore (FR-126,
       * decision V). Left out, the kernel names the flushed head when the step runs; `null` sends
       * a restore that names no head.
       */
      readonly head?: Seq | null;
    }
  /**
   * A web, API or disk-watcher change the workload issues, entering through the server's lane. The
   * step states what the change really is, because only that can explain a revision (G9): the bytes
   * a create or edit carries, and where a move takes the file.
   */
  | {
      readonly kind: "server-origin-change";
      readonly change: ServerOriginChange;
      readonly content?: Uint8Array;
      readonly toPath?: VaultPath;
    }
  /** Starts, for the first time, a device the run left down at its start (`deferDeviceStart`). */
  | { readonly kind: "start-device"; readonly device: DeviceId }
  /** `device-state-loss`: the device crashes and its store is destroyed. Its vault stays. */
  | { readonly kind: "wipe-device"; readonly device: DeviceId }
  /**
   * Partial `device-state-loss`: the device crashes and one logical store of its store is lost
   * with its stamp, while the others keep their data. Its vault stays (FR-063).
   */
  | {
      readonly kind: "lose-device-store-part";
      readonly device: DeviceId;
      readonly store: DeviceLogicalStore;
    }
  /**
   * `device-clone`, scripted: the source's durable store, vault and identity are copied onto a
   * device that has never started, which then starts. The source keeps running.
   */
  | { readonly kind: "clone-device"; readonly source: DeviceId; readonly target: DeviceId }
  /** A copy of the device's durable store is kept under this label, as a backup would hold it. */
  | { readonly kind: "save-device-store"; readonly device: DeviceId; readonly label: string }
  /**
   * The device, which must be down, comes back from the copy of a store kept under this label,
   * as when a phone is restored from an old backup. Its vault and identity stay as they are.
   */
  | { readonly kind: "restore-device-store"; readonly device: DeviceId; readonly label: string }
  /**
   * The user pairs the device, which must be down, again: it gets a token for a new device
   * identity, as pairing issues, and starts again with no store. Its vault stays.
   */
  | { readonly kind: "pair-again"; readonly device: DeviceId }
  /**
   * Every candidate the server's conflict-copy path interface proposes is occupied from now on, or
   * free again with `occupied: false` (FR-133, SP-347).
   */
  | { readonly kind: "copy-paths-occupied"; readonly occupied: boolean }
  /** The server crashes and comes back from an older copy of its store, at this journal head. */
  | { readonly kind: "rollback-server"; readonly toSeq: Seq }
  /**
   * The server crashes and the operator restores its state, plain files included, at this head of
   * its current history. With `evidence` the restore evidence stays as it was, so startup notices
   * (SP-157). Without it the evidence comes back with the state, so only a history check can.
   */
  | { readonly kind: "restore-server"; readonly toSeq: Seq; readonly evidence: boolean }
  /**
   * While the server is down, an operator changes its durable state as a restore fault would: an
   * older copy put back, or `rebuild-journal` started or finished. Only while the server is down:
   * the change is made on the doubles that reopened at the crash, exactly as a fault's change is.
   */
  | { readonly kind: "server-state"; readonly change: ServerStateChange }
  | { readonly kind: "app-state"; readonly device: DeviceId; readonly state: AppState }
  /**
   * The user answers a held-item or missing-item choice on the device (FR-118, FR-134). The ledger
   * records each `remove-local-copy` and `download-again` as the user's own decision first.
   */
  | { readonly kind: "user-choice"; readonly device: DeviceId; readonly choice: UserChoice }
  | {
      readonly kind: "arm-crash";
      readonly node: NodeId;
      readonly point: CrashPointId;
      readonly at?: ScriptedBoundary;
      readonly outbound?: OutboundFate;
      /** For a point inside a double's write: how many internal writes land before the crash. */
      readonly insideWrites?: number;
      /** For `vault-apply`: the write tears, leaving this many leading bytes at the path. */
      readonly tornPrefix?: number;
    }
  | { readonly kind: "crash"; readonly node: NodeId; readonly outbound?: OutboundFate }
  | { readonly kind: "restart"; readonly node: NodeId }
  | {
      readonly kind: "network-fault";
      readonly selector: ScriptedSelector;
      readonly fault: MessageFault;
    }
  | { readonly kind: "hint-channel"; readonly device: DeviceId; readonly state: "up" | "down" }
  /** The user changes the device's selective-sync rules, and the device is told (FR-045). */
  | {
      readonly kind: "selective-sync";
      readonly device: DeviceId;
      readonly excludedFolders: readonly VaultPath[];
    }
  /**
   * The device's platform holds files up to this size, or any size when null (FR-046). Only while
   * the device is down, so the limit is fixed for each run of its machine.
   */
  | {
      readonly kind: "device-file-limit";
      readonly device: DeviceId;
      readonly maxFileSize: number | null;
    }
  /**
   * The device's path interface reports that it cannot represent these paths, replacing any it
   * reported before (FR-049). Only while the device is down, so each run of its machine sees one
   * pure answer. The ledger records each path as a capability the harness scripted.
   */
  | {
      readonly kind: "device-unrepresentable";
      readonly device: DeviceId;
      readonly paths: readonly VaultPath[];
    }
  /**
   * The device's software now supports these protocol versions, as after an upgrade
   * (`DeviceConfig.protocolVersions`). Only while the device is down, so each run of its machine
   * has one set. The run must have been built with `protocol` for a version beyond the shipped one.
   */
  | {
      readonly kind: "device-protocol-versions";
      readonly device: DeviceId;
      readonly versions: readonly number[];
    }
  /** Runs until nothing more can happen without a further step. */
  | { readonly kind: "settle" }
  | { readonly kind: "settle-until"; readonly condition: ScriptedCondition }
  /** Lets virtual time pass, with everything due in it delivered. */
  | { readonly kind: "advance"; readonly ms: number }
  /**
   * Lets virtual time pass until the running device is at this work at the `nth` event that finds it
   * so, counted from 1, or until `ms` have passed. The next step then falls in the middle of that
   * work. It only chooses a moment: nothing is judged by what the device says it is doing.
   */
  | {
      readonly kind: "advance-until-busy";
      readonly device: DeviceId;
      readonly work: DeviceWork;
      readonly nth: number;
      readonly ms: number;
    };

export interface ScriptedSchedule {
  /** Unsigned 32-bit. Defaults to 1. */
  readonly seed?: number;
  /** The paired devices. Defaults to A and B. */
  readonly devices?: readonly DeviceId[];
  /** Violations the schedule expects. The run stops as soon as one of them is found. */
  readonly declared?: readonly ViolationKind[];
  /** The devices stay down until a `start-device` step, so a starting state can be seeded first. */
  readonly deferDeviceStart?: boolean;
  /** The run's fault types as data, so a replay rebuilds them (FR-112). Defaults to none. */
  readonly faults?: FaultPlan;
  readonly steps: readonly ScriptedStep[];
}

/** The devices' merge double as a planted wrapper sees it: answering at once. */
export type DeviceMergeDouble = Pick<
  ScriptedMergePolicy | LineMergePolicy,
  "id" | "mergeability" | "validate" | "merge"
>;

/** Wraps the server store double's `commit` (`ScriptedRunOptions.serverStoreCommit`). */
export type ServerStoreCommitWrapper = (
  commit: (transaction: CommitTransaction) => CommitResult,
  transaction: CommitTransaction,
  store: InMemoryServerStore,
  disk: ServerStoreDisk,
) => CommitResult;

/** Everything a run needs that a schedule cannot state. Machines are for tests of the kernel. */
export interface ScriptedRunOptions {
  readonly seed?: number;
  readonly devices?: readonly DeviceId[];
  readonly captureTrace?: boolean;
  readonly serverMachine?: ServerMachine;
  readonly deviceMachine?: DeviceMachine;
  /**
   * A wrapper around the server store double's `commit`, for a planted fault at the double's
   * boundary (section 6). It is given the double's own commit, the double and its disk. Tests of
   * the kernel only.
   */
  readonly serverStoreCommit?: ServerStoreCommitWrapper;
  /**
   * A wrapper around the devices' merge double, for a planted fault at that double's boundary
   * (section 6). What the wrapped double computes is what the ledger's observer sees. Tests of the
   * kernel only.
   */
  readonly deviceMergePolicy?: (policy: DeviceMergeDouble) => DeviceMergeDouble;
  /** Lowers the safety net below, for a test that must reach it quickly. */
  readonly maxStepsPerDrive?: number;
  /** What the merge doubles of the devices and the server do. Defaults to no scripted merges. */
  readonly merge?: ScriptedMergePolicyOptions;
  /**
   * The server's merge double, when it must answer differently from the devices', as when only the
   * server's validator rejects a merge output (SP-068). Defaults to the same script as `merge`.
   */
  readonly serverMerge?: ScriptedMergePolicyOptions;
  /** The kernel's independent merge oracle. Defaults to the same script as `merge` (INV-4). */
  readonly mergeOracle?: ScriptedMergePolicyOptions;
  /**
   * Only the server starts with the run. Each device stays down until a `start-device` step, so a
   * task can seed the server once it serves, and each device's store before that device boots.
   */
  readonly deferDeviceStart?: boolean;
  /** The path policy every machine shares, as when it rejects a path (SP-078). Defaults to none. */
  readonly paths?: ScriptedPathPolicyOptions;
  /**
   * The server's own path policy, when only the server judges a path, as when only the server
   * reports `.trash/` outside the synced set (SP-247). Defaults to `paths`.
   */
  readonly serverPaths?: ScriptedPathPolicyOptions;
  /** A device's own path policy, by device, when it differs from `paths`. Each defaults to `paths`. */
  readonly devicePaths?: Readonly<Partial<Record<DeviceId, ScriptedPathPolicyOptions>>>;
  /**
   * Fault types registered with the run, each disabled unless enabled there (FR-110, FR-114). An
   * enabled network fault acts until the heal phase. Defaults to none.
   */
  readonly faults?: FaultSetup;
  /**
   * Which doubles answer for merges, retention and the delete guard: the scripted ones scenarios
   * use, or the models random runs use (section 3, "Random workload"). Defaults to `scripted`.
   */
  readonly models?: "scripted" | "random";
  /**
   * The most events heal and settle may dispatch before the run fails with `no-quiescence`. Random
   * runs set the contract's 50,000. Defaults to none, so a scripted run is not limited (SP-059).
   */
  readonly quiescenceStepCap?: number;
  /**
   * Whether `finish` also runs the INV-9 twin, which repeats every step with changed device clocks
   * (section 11). `runSeed` runs its own twin, of the whole random run, and turns this one off.
   * Defaults to true for the real machines. A machine given above is shared with the twin, so a run
   * with one has a twin only when it says so, because a test's scripted machine may keep state of
   * its own that a second run would see.
   */
  readonly twin?: boolean;
  /**
   * The run's protocol versions (wire-protocol section 2). Defaults to the shipped version 1 alone
   * on the server, on every device and on the wire.
   */
  readonly protocol?: RunProtocol;
  /**
   * The server's device-state interval, so its timer evaluates the `behind` and `beyond retention`
   * flags (FR-106). Defaults to none, so no device-state timer runs.
   */
  readonly deviceStateIntervalMs?: number;
  /**
   * Every candidate the server's conflict-copy path interface proposes is occupied from the start,
   * until a `copy-paths-occupied` step frees them (FR-133, SP-347). Defaults to false.
   */
  readonly copyPathsOccupied?: boolean;
  /**
   * Whether checkpoints remember what they read and found (`CheckpointMemo`), and the kernel the
   * hashes of the bytes the vault doubles store and the count of unapplied plain-file changes in each
   * store table. Defaults to true. Off, everything is read and checked afresh, which is slow and
   * finds exactly the same; a test compares the two.
   */
  readonly checkpointMemo?: boolean;
}

/**
 * A run with more than the shipped protocol version, as the N-1 scenarios and the `mixed-version`
 * profile need: the server's registry, the device wire of each extra version, and the versions each
 * named device supports (`DeviceConfig.protocolVersions`). A device not named supports version 1.
 */
export interface RunProtocol {
  readonly registry: VersionRegistry;
  readonly wires: readonly DeviceWire[];
  readonly deviceVersions?: Readonly<Record<DeviceId, readonly number[]>>;
}

/** A delete guard double: the scripted one, or the threshold model random runs use. */
type GuardDouble = DeleteGuardPort & {
  scriptOperation(operationId: OperationId, answer: DeleteAnswer): void;
  scriptBatch(batchId: string, answer: { kind: "hold" }): void;
  crash(): GuardDouble;
};

/** A retention double: the scripted one, or the retention model random runs use. */
type RetentionDouble = ScriptedRetention | RetentionModel;

/**
 * The delete guard's script by file, which a scenario can state before it knows the operation ID
 * a device or the server will generate (SP-082, SP-090). The first consult of a delete of that
 * file is scripted on the guard double, which then records its answer durably as for any other
 * script. Like the double's own script, this one is not durable. Every request the guard is asked
 * is recorded as it arrives, so a scenario can see that a delete passed through it.
 */
class GuardScript {
  readonly #byFile = new Map<FileId, HoldId>();
  #holdDiskChanges = false;
  readonly requests: DeleteRequest[] = [];

  /** Every delete of this file the guard is first asked about is held under this hold ID. */
  holdDeletesOf(file: FileId, holdId: HoldId): void {
    this.#byFile.set(file, holdId);
  }

  /** Every batch of disk changes the guard is first asked about is held (FR-132, SP-345). */
  holdDiskChanges(): void {
    this.#holdDiskChanges = true;
  }

  port(current: () => GuardDouble): DeleteGuardPort {
    return {
      consult: (request) => {
        this.requests.push(structuredClone(request));
        const guard = current();
        const holdId = this.#byFile.get(request.file);
        if (holdId !== undefined) {
          guard.scriptOperation(request.operationId, { kind: "hold", holdId });
        }
        return guard.consult(request);
      },
      consultDiskChanges: (batch) => {
        const guard = current();
        if (this.#holdDiskChanges) guard.scriptBatch(batch.batchId, { kind: "hold" });
        return guard.consultDiskChanges(batch);
      },
    };
  }
}

const DEFAULT_SEED = 1;
const DEFAULT_DEVICES: readonly DeviceId[] = ["A", "B"];
/** The epoch the scripted server starts in: E1 of the spec's baseline. */
export const SCRIPTED_EPOCH = "11111111-1111-4111-8111-111111111111" as EpochId;

/**
 * Bytes per upload chunk and per download slice, on the server and on every device. FR-055 lets
 * the chunk size change only how content is divided, so any positive size is faithful. 64 bytes
 * keeps the short contents scenarios use inside one chunk, as SP-299 needs, while a scenario that
 * needs many chunks (SP-184 uploads 10) can build that content from a few hundred bytes.
 */
export const SCRIPTED_CHUNK_SIZE = 64;

/**
 * A safety net, not the contract's step cap, which applies to random runs only. A schedule that
 * dispatches this many events in one settle is treated as never settling, rather than as a hang.
 */
const MAX_STEPS_PER_DRIVE = 500_000;
const MAX_HEAL_ROUNDS = 8;

/** How many `plain-file-retry` firings heal and settle wait for (`#plainRetryAwaited`). */
const PLAIN_RETRIES_AWAITED = 3;
const NEVER_LANDS = Number.MAX_SAFE_INTEGER;

/** The methods of each double that change it to set up a scenario, and so belong in the schedule. */
const SEED_METHODS: Readonly<Record<SeedTarget["double"], readonly string[]>> = {
  "server-store": [
    "storeContent",
    "userWrite",
    "userRemove",
    "setQuota",
    "setRetentionFloor",
    "expireSnapshotsBelow",
    "scriptFindings",
    "applyPlainFile",
    "failPlainFile",
    "landEditAfterCheck",
    "loseContent",
  ],
  retention: [
    "addContent",
    "proposeFloor",
    "startEpoch",
    "pin",
    "addUndoPoint",
    "deleteUndoPoint",
    "setQuotaReached",
    "runMaintenance",
  ],
  auth: ["bindLineage", "revoke", "reinstate"],
  guard: ["holdDeletesOf", "holdDiskChanges"],
  "device-store": ["stage"],
  "device-vault": ["seedFile", "setClockSkew"],
  "restore-evidence": ["reportProblem"],
};

/** The durable effects a double can be scripted to crash inside of. */
const INNER_CRASH_KINDS: readonly string[] = [
  "commit",
  "store-content",
  "apply-plain-file",
  "open-upload",
  "put-chunk",
  "device-commit",
  "stage-content",
  "vault-apply",
];

interface InnerCrash {
  readonly kind: string;
  readonly occurrence: number;
  seen: number;
  readonly arm: () => void;
}

/** A file a group move took to a temporary path. It must land at the step's target. */
interface FileInTransit {
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
}

interface DeviceRig {
  readonly name: DeviceId;
  readonly storeDisk: DeviceStoreDisk;
  readonly vaultDisk: VaultDisk;
  store: InMemoryDeviceStore;
  vault: LocalVaultDouble;
  readonly removals: LocalRemoval[];
  /** By temporary path. */
  readonly inTransit: Map<VaultPath, FileInTransit>;
  tornSeen: number;
  clockMs: number;
  /** Whether the save being performed continues the local content. */
  saveDerived: "local" | "none";
  /** The selective-sync rules the user has set, read by the device through its port. */
  readonly selectiveSync: ScriptedDeviceCapabilities;
  /** The ledger's record of those rules, ended when the user changes them. */
  readonly selectiveSyncCauses: SelectiveSyncCause[];
  /** The largest file the platform holds. Changed only while the device is down. */
  maxFileSize: number;
  /** The ledger's record of each file whose current revision is over that limit, by file. */
  readonly fileLimitCauses: Map<FileId, FileLimitCause>;
  /** Paths the device's path interface cannot represent. Changed only while the device is down. */
  unrepresentable: ReadonlySet<VaultPath>;
  /** The ledger's record of each of those paths, ended when the scripted set changes. */
  unrepresentableCauses: readonly CapabilityCause[];
  /** The protocol versions the device supports, or undefined for the default. Changed only while down. */
  protocolVersions?: readonly number[] | undefined;
  /** What the device has shown its user. */
  readonly status: RecordingStatusSink;
  /** The device's keychain, which a clone copies with the rest of the device. */
  readonly identity: InMemoryDeviceIdentity;
}

/** A live-update hint as the server sent it. Scenario assertions may read these. */
export interface HintRecord {
  readonly at: number;
  /** The device the connection belonged to, or null for a connection that has gone. */
  readonly device: DeviceId | null;
  readonly hint: Hint;
  /** Which start of the server sent it: 1 before its first restart. */
  readonly serverIncarnation: number;
}

/** One message as it really crossed the wire, decoded. Scenario assertions may read these. */
export type WireRecord =
  | {
      readonly event: "request-sent";
      readonly at: number;
      readonly device: DeviceId;
      readonly request: Request;
    }
  | {
      readonly event: "response-sent";
      readonly at: number;
      /** The device the connection belonged to, or null for a connection that has gone. */
      readonly device: DeviceId | null;
      readonly response: Response;
      /** Which start of the server sent it: 1 before its first restart. */
      readonly serverIncarnation: number;
      /** How many committed plain-file changes the server's store held unapplied when it sent it. */
      readonly pendingPlainChanges: number;
    }
  | {
      readonly event: "response-arrived";
      readonly at: number;
      readonly device: DeviceId;
      readonly response: Response;
    };

/**
 * One call a device made to its merge double, with what the double answered. Scenario assertions
 * may read these to see that the device merged and validated before it chose a conflict copy.
 */
export type PolicyCall =
  | {
      readonly kind: "merge";
      readonly device: DeviceId;
      readonly path: VaultPath;
      readonly result: MergeResult["kind"];
      /** The merged content's hash, or null when the double did not merge. */
      readonly contentHash: ContentHash | null;
    }
  | {
      readonly kind: "validate";
      readonly device: DeviceId;
      readonly path: VaultPath;
      readonly contentHash: ContentHash;
      readonly result: ValidationResult["kind"];
    };

/** Calls both observers' hooks, the first first. Every hook is listed, so none can be missed. */
function bothObservers(first: DriverObserver, second: DriverObserver): Required<DriverObserver> {
  return {
    requestSent: (...args) => {
      first.requestSent?.(...args);
      second.requestSent?.(...args);
    },
    requestArrived: (...args) => {
      first.requestArrived?.(...args);
      second.requestArrived?.(...args);
    },
    serverInput: (...args) => {
      first.serverInput?.(...args);
      second.serverInput?.(...args);
    },
    writeLaneEffect: (...args) => {
      first.writeLaneEffect?.(...args);
      second.writeLaneEffect?.(...args);
    },
    writeLaneIdle: () => {
      first.writeLaneIdle?.();
      second.writeLaneIdle?.();
    },
    responseSent: (...args) => {
      first.responseSent?.(...args);
      second.responseSent?.(...args);
    },
    responseArrived: (...args) => {
      first.responseArrived?.(...args);
      second.responseArrived?.(...args);
    },
    transferDelivered: (...args) => {
      first.transferDelivered?.(...args);
      second.transferDelivered?.(...args);
    },
    capabilitiesRequested: (...args) => {
      first.capabilitiesRequested?.(...args);
      second.capabilitiesRequested?.(...args);
    },
    capabilitiesSent: (...args) => {
      first.capabilitiesSent?.(...args);
      second.capabilitiesSent?.(...args);
    },
    capabilitiesArrived: (...args) => {
      first.capabilitiesArrived?.(...args);
      second.capabilitiesArrived?.(...args);
    },
    hintSent: (...args) => {
      first.hintSent?.(...args);
      second.hintSent?.(...args);
    },
    nodeStarted: (...args) => {
      first.nodeStarted?.(...args);
      second.nodeStarted?.(...args);
    },
    nodeCrashed: (...args) => {
      first.nodeCrashed?.(...args);
      second.nodeCrashed?.(...args);
    },
  };
}

/** Forwards to whichever instance of a double is current, apart from the methods it overrides. */
function delegate<T extends object>(current: () => T, overrides: Partial<T> = {}): T {
  return new Proxy({} as T, {
    get(_shell, property) {
      const own = overrides[property as keyof T];
      if (own !== undefined) return own;
      const target = current();
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Each file's current revision, as the checkers judge it: the higher ordinal on the file's line
 * (2.5), then the later sequence, then the higher ID, so a store that repeats an ordinal still has
 * one current revision.
 */
function currentRevisions(revisions: Iterable<Revision>): Map<FileId, Revision> {
  const order = <T extends bigint | number | string>(a: T, b: T): number =>
    a < b ? -1 : a > b ? 1 : 0;
  const current = new Map<FileId, Revision>();
  for (const revision of revisions) {
    const known = current.get(revision.fileId);
    const newer =
      known === undefined ||
      (order(revision.fileOrdinal, known.fileOrdinal) ||
        order(revision.seq, known.seq) ||
        order(revision.revisionId, known.revisionId)) > 0;
    if (newer) current.set(revision.fileId, revision);
  }
  return current;
}

function canonicalText(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Uint8Array) return `b${[...value].join(",")}`;
  if (Array.isArray(value)) return `[${value.map(canonicalText).join(",")}]`;
  const record = value as Record<string, unknown>;
  const fields = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalText(record[key])}`);
  return `{${fields.join(",")}}`;
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class ScriptedRun {
  readonly ledger = new GhostLedger();
  readonly driver: EffectDriver;
  readonly seed: number;
  readonly devices: readonly DeviceId[];
  readonly deferDeviceStart: boolean;

  readonly #config: MachineConfig;
  /**
   * The secret the server signs with now: deterministic, and the same after every restart. Only
   * `secret-loss` replaces it, and a restore brings back the secret of the restored state's
   * generation (FR-010).
   */
  #crypto = new FixedSecretCrypto();
  /** Every secret the server has had, by generation, so a restore can bring one back. */
  readonly #secrets = new Map<number, FixedSecretCrypto>([[1, this.#crypto]]);
  /**
   * The server's tagging port, which always signs with its current secret. It is public so a seeded
   * starting state can carry positions, epochs and lineages the server really issued.
   */
  readonly cryptoPort: CryptoPort = {
    hash: (bytes) => this.#crypto.hash(bytes),
    tag: (domain, fields) => this.#crypto.tag(domain, fields),
    verify: (domain, fields, tag) => this.#crypto.verify(domain, fields, tag),
    generation: () => this.#crypto.generation(),
  };
  #secretLosses = 0;
  /** Changes a restore fault asked for at the server's next crash (`ServerStateHooks.whileDown`). */
  readonly #whileDown: ServerStateChange[] = [];
  readonly #restartSequences: RestartSequenceSource[] = [];
  /** The restored server's next sequence a `RestartSequenceSource` chose, until its gap commit. */
  #restartSeq: Seq | null = null;
  readonly #serverConfig: ServerMachineConfig;
  /** The server's conflict-copy path interface, which a scenario may switch to occupied. */
  readonly #serverCopyPaths: SwitchableCopyPath;
  readonly #deviceConfig: DeviceConfig;
  /** Each device's own path policy, for a device given one in `devicePaths`. */
  readonly #devicePaths = new Map<DeviceId, MachineConfig["paths"]>();
  readonly #serverDisk: ServerStoreDisk;
  readonly #rigs = new Map<DeviceId, DeviceRig>();
  readonly #observer: LedgerObserver;
  readonly #wire: WireRecord[] = [];
  readonly #hints: HintRecord[] = [];
  readonly #capabilitiesWire: CapabilitiesWireRecord[] = [];
  readonly #policyCalls: PolicyCall[] = [];
  /** Plain-file failures the schedule scripted, still to be matched to the step each one fails. */
  readonly #plainFailures: { readonly path: VaultPath | null; remaining: number }[] = [];
  /** Edits scripted to land inside the next plain-file step at a path, by content hash (SP-371). */
  readonly #editsAfterCheck = new Map<VaultPath, ContentHash>();
  readonly #alerts = new RecordingAlertSink();
  #store: InMemoryServerStore;
  #retention: RetentionDouble;
  #evidence: ScriptedRestoreEvidence;
  #auth: AcceptAllAuth;
  #guard: GuardDouble;
  readonly #guardScript = new GuardScript();

  /** A copy of the server's store at each journal head, for a scripted rollback. */
  readonly #snapshots = new TableHistory();
  /** Device stores kept by `save-device-store`, by label. */
  readonly #savedStores = new Map<string, DeviceStoreDisk["tables"]>();
  /** The node of each identity a device was paired again under, by that identity. */
  readonly #pairedAgain = new Map<DeviceId, DeviceId>();
  readonly #inner = new Map<NodeId, InnerCrash[]>();
  readonly #steps: ScriptedStep[] = [];
  /** What the decision log records of the run's faults. */
  readonly #faultPlan: FaultPlan | undefined;
  /** The positions in `#steps` of the steps that threw, which a twin must refuse too. */
  readonly #refused = new Set<number>();
  readonly #haltOn = new Set<ViolationKind>();
  readonly #seen = new Set<string>();
  readonly #violations: Violation[] = [];
  readonly #maxStepsPerDrive: number;
  readonly #mergePolicy: ScriptedMergePolicy | LineMergePolicy;
  readonly #serverMergePolicy: ScriptedMergePolicy | LineMergePolicy;
  readonly #options: ScriptedRunOptions;
  /** The step count at which heal and settle stop with `no-quiescence`, or null with no cap. */
  #capAt: number | null = null;
  #stepCount = 0;
  #correlation = 0;
  /** Scripted folder moves made so far, which name their operation IDs. */
  #scriptedMoves = 0;
  #dirty = true;
  /** What the last snapshot read, so unchanged tables are not read again. */
  readonly #memo: Memo;
  /** Hashes of the bytes the vault doubles store, by the stored copy. */
  readonly #storedHashes = new WeakMap<Uint8Array, ContentHash>();
  /** Unapplied plain-file changes, by the store's table they were counted in. */
  readonly #pendingCounts = new WeakMap<object, number>();
  #halted = false;
  #result: RunResult | null = null;

  constructor(options: ScriptedRunOptions = {}) {
    this.seed = options.seed ?? DEFAULT_SEED;
    this.devices = options.devices ?? DEFAULT_DEVICES;
    this.deferDeviceStart = options.deferDeviceStart === true;
    this.#memo = options.checkpointMemo === false ? NO_MEMO : new CheckpointMemo();
    this.#faultPlan = faultPlanOf(options.faults);
    this.#maxStepsPerDrive = options.maxStepsPerDrive ?? MAX_STEPS_PER_DRIVE;
    this.#options = options;
    const models = options.models === "random";
    this.#mergePolicy = models ? new LineMergePolicy() : new ScriptedMergePolicy(options.merge);
    this.#serverMergePolicy =
      options.serverMerge === undefined
        ? this.#mergePolicy
        : new ScriptedMergePolicy(options.serverMerge);
    this.#config = {
      paths: new ScriptedPathPolicy(options.paths),
      conflictCopyPaths: new RevisionSuffixCopyPath(),
      versions: options.protocol?.registry ?? defaultVersionRegistry(),
    };
    this.#serverCopyPaths = new SwitchableCopyPath(options.copyPathsOccupied === true);
    this.#serverConfig = {
      ...this.#config,
      conflictCopyPaths: this.#serverCopyPaths,
      ...(options.serverPaths === undefined
        ? {}
        : { paths: new ScriptedPathPolicy(options.serverPaths) }),
      cryptoPort: this.cryptoPort,
      // A device paired again keeps its node, so its live connection is that node's.
      liveUpdateConnection: (device) => liveConnectionId(this.#pairedAgain.get(device) ?? device),
      chunkSize: SCRIPTED_CHUNK_SIZE,
      ...(options.deviceStateIntervalMs === undefined
        ? {}
        : { deviceStateIntervalMs: options.deviceStateIntervalMs }),
    };
    this.#deviceConfig = {
      ...this.#config,
      vault: SCRIPTED_VAULT,
      chunkSize: SCRIPTED_CHUNK_SIZE,
    };
    this.#serverDisk = newServerDisk(SCRIPTED_EPOCH);
    this.#snapshots.record(0n as Seq, this.#serverDisk.tables);
    this.#store = new InMemoryServerStore({}, this.#serverDisk);
    this.#store.plainPaths(SCRIPTED_VAULT);
    this.#retention = new (models ? RetentionModel : ScriptedRetention)({
      source: { contentHeld: (vault, hash) => this.#store.contentHeld(vault, hash) },
      onRemove: (vault, hash) => this.#retentionRemoves(vault, hash),
      onFloor: (vault, floor) => {
        this.#store.setRetentionFloor(vault, floor);
        this.ledger.recordRetentionFloor(floor);
      },
      compact: (vault) => this.#compactJournal(vault),
    });
    this.#evidence = new ScriptedRestoreEvidence();
    this.#auth = new AcceptAllAuth(SCRIPTED_EPOCH);
    this.#guard = models ? new ThresholdDeleteGuard() : new ScriptedDeleteGuard();

    this.#observer = new LedgerObserver({
      ledger: this.ledger,
      serverDisk: this.#serverDisk,
      memo: this.#memo,
      deviceDisk: (device) => this.#rig(device).storeDisk,
      deviceOfConnection: (connection) => this.driver.network.deviceOf(connection),
      changed: () => {
        this.#dirty = true;
      },
      // The models' oracle is a line merge of its own, never the instance the machines use.
      oracle: models
        ? new LineMergePolicy()
        : new ScriptedMergePolicy(options.mergeOracle ?? options.merge),
    });

    for (const name of this.devices) {
      const storeDisk = newDeviceDisk();
      const vaultDisk = newVaultDisk();
      this.#rigs.set(name, {
        name,
        storeDisk,
        vaultDisk,
        store: new InMemoryDeviceStore(storeDisk),
        vault: new LocalVaultDouble(
          {
            staged: (hash) => storeDisk.tables.staged.get(hash) ?? null,
            echoDelayMs: () => this.driver.streams.stream("effect-latency").nextInRange(1, 20),
            onUserAction: (action) => this.#userAction(name, action),
            clockSkewMs: (clockMs) => this.driver.clocks.skewMs(name, clockMs),
          },
          vaultDisk,
        ),
        removals: [],
        inTransit: new Map(),
        tornSeen: 0,
        clockMs: 0,
        saveDerived: "local",
        selectiveSync: new ScriptedDeviceCapabilities(),
        selectiveSyncCauses: [],
        maxFileSize: Number.POSITIVE_INFINITY,
        fileLimitCauses: new Map(),
        unrepresentable: new Set(),
        unrepresentableCauses: [],
        protocolVersions: options.protocol?.deviceVersions?.[name],
        status: new RecordingStatusSink(),
        identity: new InMemoryDeviceIdentity({ user: "user", vault: SCRIPTED_VAULT }),
      });
    }

    this.driver = new EffectDriver({
      seed: this.seed,
      observer: bothObservers(this.#observer, this.#wireObserver()),
      captureTrace: options.captureTrace === true,
      ...(options.faults === undefined ? {} : { faults: options.faults }),
      deviceState: {
        loseState: (device) => this.#destroyStore(device),
        clone: (source, target) => this.#cloneDevice(source, target),
      },
      serverState: this.#serverStateHooks(),
      ...(options.protocol === undefined
        ? {}
        : {
            networkVersions: {
              registry: options.protocol.registry,
              wires: options.protocol.wires,
            },
          }),
      server: {
        config: this.#serverConfig,
        ports: this.#serverPorts(),
        reopen: (ports) => this.#reopenServer(ports),
        ...(options.serverMachine === undefined ? {} : { machine: options.serverMachine }),
      },
      devices: this.devices.map((name) => ({
        id: name,
        config: this.#deviceConfigFor(this.#rig(name)),
        ports: this.#devicePorts(this.#rig(name)),
        reopen: (ports: DevicePorts) => this.#reopenDevice(name, ports),
        ...(options.deviceMachine === undefined ? {} : { machine: options.deviceMachine }),
      })),
    });
    this.driver.start(this.deferDeviceStart ? [SERVER_NODE] : undefined);
  }

  // Wiring the doubles.

  /**
   * A device's configuration. Its capabilities are the device core's defaults, except that a file
   * larger than the rig's limit does not fit. The limit changes only while the device is down, so
   * each incarnation of the machine sees one pure answer.
   */
  #deviceConfigFor(rig: DeviceRig): DeviceConfig {
    const paths = this.#pathsOf(rig.name);
    return {
      ...this.#deviceConfig,
      paths,
      // Read at each start of the machine, so an upgrade made while down takes effect on restart.
      get protocolVersions() {
        return rig.protocolVersions;
      },
      capabilities: {
        canRepresent: (path) => paths.check(path).ok && !rig.unrepresentable.has(path),
        fitsOnDevice: (size) => size <= rig.maxFileSize,
        inSelectiveSync: (rules, path) =>
          !rules.excludedFolders.some(
            (folder) => paths.sameKey(folder, path) || paths.isAncestor(folder, path),
          ),
      },
    };
  }

  /** The path policy a device was started with: its own from `devicePaths`, or the shared one. */
  #pathsOf(device: DeviceId): MachineConfig["paths"] {
    const own = this.#options.devicePaths?.[device];
    if (own === undefined) return this.#config.paths;
    let policy = this.#devicePaths.get(device);
    if (policy === undefined) {
      policy = new ScriptedPathPolicy(own);
      this.#devicePaths.set(device, policy);
    }
    return policy;
  }

  /** Records every sequenced request and every response, as it really crossed the wire. */
  #wireObserver(): DriverObserver {
    const deviceOf = (node: NodeId): DeviceId => node as DeviceId;
    return {
      requestSent: (device, request) => {
        this.#wire.push({
          event: "request-sent",
          at: this.driver.now,
          device: deviceOf(device),
          request,
        });
      },
      responseSent: (connection, response) => {
        const device = this.driver.network.deviceOf(connection);
        this.#wire.push({
          event: "response-sent",
          at: this.driver.now,
          device: device === null ? null : deviceOf(device),
          response,
          serverIncarnation: this.driver.incarnationOf(SERVER_NODE),
          pendingPlainChanges: this.#pendingPlainChanges(),
        });
      },
      responseArrived: (device, response) => {
        this.#wire.push({
          event: "response-arrived",
          at: this.driver.now,
          device: deviceOf(device),
          response,
        });
      },
      capabilitiesRequested: (device, request) => {
        this.#capabilitiesWire.push(
          capabilitiesRecord.requested(this.driver.now, deviceOf(device), request),
        );
      },
      capabilitiesSent: (connection, capabilities) => {
        const device = this.driver.network.deviceOf(connection);
        const to = device === null ? null : deviceOf(device);
        this.#capabilitiesWire.push(capabilitiesRecord.sent(this.driver.now, to, capabilities));
      },
      capabilitiesArrived: (device, capabilities) => {
        this.#capabilitiesWire.push(
          capabilitiesRecord.arrived(this.driver.now, deviceOf(device), capabilities),
        );
      },
      hintSent: (connection, hint) => {
        const device = this.driver.network.deviceOf(connection);
        this.#hints.push({
          at: this.driver.now,
          device: device === null ? null : deviceOf(device),
          hint,
          serverIncarnation: this.driver.incarnationOf(SERVER_NODE),
        });
      },
    };
  }

  #rig(device: DeviceId): DeviceRig {
    const rig = this.#rigs.get(device);
    if (rig === undefined) throw new DriverUsageError(`unknown device ${device}`);
    return rig;
  }

  #serverPorts(): ServerPorts {
    return {
      store: delegate(() => this.#store, {
        commit: (transaction: CommitTransaction) => this.#serverCommit(transaction),
        storeContent: (command) =>
          this.#durable(SERVER_NODE, "store-content", () => this.#store.storeContent(command)),
        // The harness's own record of when the server's disk check read the disk (G5).
        scanDisk: (vault) => {
          const findings = this.#store.scanDisk(vault);
          this.ledger.recordDiskCheck();
          return findings;
        },
        applyPlainFile: (step) => {
          const result = this.#withEditsAfterCheck(step, () =>
            this.#durable(SERVER_NODE, "apply-plain-file", () => this.#store.applyPlainFile(step)),
          );
          if (result.kind === "applied") this.#notePlainWrite(step);
          if (result.kind === "failed") this.#notePlainFailure(step);
          return result;
        },
        openUpload: (command) => {
          this.#store.setNow(this.driver.now);
          return this.#durable(SERVER_NODE, "open-upload", () => this.#store.openUpload(command));
        },
        putChunk: (command) => {
          this.#store.setNow(this.driver.now);
          const result = this.#durable(SERVER_NODE, "put-chunk", () =>
            this.#store.putChunk(command),
          );
          this.#notePartialUpload(command.hash);
          return result;
        },
        readContent: (range) => {
          const bytes = this.#store.readContent(range);
          this.#notePartialDownload(range.hash, bytes);
          return bytes;
        },
      }),
      retention: delegate(() => this.#retention),
      evidence: delegate(() => this.#evidence),
      auth: delegate(() => this.#auth),
      guard: this.#guardScript.port(() => this.#guard),
      merge: this.#serverMergePolicy,
      alerts: this.#alerts,
    };
  }

  #devicePorts(rig: DeviceRig): DevicePorts {
    const { identity } = rig;
    identity.pair(this.#auth.tokenFor(rig.name, SCRIPTED_VAULT));
    return {
      store: delegate(() => rig.store, {
        commit: (transaction: DeviceTransaction) => this.#deviceCommit(rig, transaction),
        stage: (hash: ContentHash, bytes: Uint8Array) => {
          try {
            return this.#durable(rig.name, "stage-content", () => rig.store.stage(hash, bytes));
          } finally {
            this.#noteStaged(rig, hash);
          }
        },
      }),
      vault: delegate(() => rig.vault, {
        applyIntent: (intent: VaultIntent) => this.#applyIntent(rig, intent),
        read: (path: VaultPath) => this.#vaultRead(rig, path),
        hash: (path: VaultPath) => this.#vaultHash(rig, path),
      }),
      hasher: new Sha256ContentHasher(),
      capabilities: rig.selectiveSync,
      merge: this.#observedMerge(rig.name),
      choices: new RecordingHeldItemChoices(),
      status: rig.status,
      identity,
    };
  }

  /** The device's merge double, with every merge it computes seen by the ledger's observer. */
  #observedMerge(device: DeviceId): MergePolicy {
    const wrap = this.#options.deviceMergePolicy;
    const policy = wrap === undefined ? this.#mergePolicy : wrap(this.#mergePolicy);
    return {
      id: policy.id,
      mergeability: (path) => policy.mergeability(path),
      validate: (input) => {
        const result = policy.validate(input);
        this.#policyCalls.push({
          kind: "validate",
          device,
          path: input.path,
          contentHash: sha256ContentHash(input.content),
          result: result.kind,
        });
        return result;
      },
      merge: (input: MergeInput): MergeResult => {
        const result = policy.merge(input);
        this.#policyCalls.push({
          kind: "merge",
          device,
          path: input.path,
          result: result.kind,
          contentHash: result.kind === "merged" ? sha256ContentHash(result.content) : null,
        });
        if (result.kind === "merged") this.#observer.mergeComputed(device, input, result.content);
        return result;
      },
    };
  }

  /** A crash can land after the flush, so what counts is whether the durable layer holds them. */
  #noteStaged(rig: DeviceRig, hash: ContentHash): void {
    if (!rig.storeDisk.tables.staged.has(hash)) return;
    this.ledger.recordContentStaged({ device: rig.name, contentHash: hash });
    this.#dirty = true;
  }

  /** A read at the double returning bytes is what starts the duty to keep them (INV-7). */
  #vaultRead(rig: DeviceRig, path: VaultPath): Uint8Array | null {
    const bytes = rig.vault.read(path);
    if (bytes !== null) {
      this.ledger.recordVaultRead({
        device: rig.name,
        path,
        contentHash: sha256ContentHash(bytes),
      });
      this.#dirty = true;
    }
    return bytes;
  }

  /** A delete check that found a file at the path asks for no delete (FR-130, owner decision F). */
  #vaultHash(rig: DeviceRig, path: VaultPath): ContentHash | null {
    const hash = rig.vault.hash(path);
    this.ledger.recordVaultHash({ device: rig.name, path, contentHash: hash });
    return hash;
  }

  /** What an unfinished upload has received so far is a partial transfer (INV-4). */
  #notePartialUpload(hash: ContentHash): void {
    for (const upload of this.#serverDisk.tables.uploads.values()) {
      if (upload.complete || upload.session.contentHash !== hash) continue;
      const parts: Uint8Array[] = [];
      const indexes = [...upload.chunks.keys()].sort((a, b) => a - b);
      for (const [position, index] of indexes.entries()) {
        if (index !== position) break;
        parts.push(upload.chunks.get(index) as Uint8Array);
      }
      const size = parts.reduce((total, part) => total + part.length, 0);
      if (size === 0 || size >= upload.session.totalSize) continue;
      const received = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) {
        received.set(part, offset);
        offset += part.length;
      }
      this.ledger.recordPartialTransfer(sha256ContentHash(received));
    }
  }

  /** A range shorter than the whole content is a partial transfer (INV-4). */
  #notePartialDownload(hash: ContentHash, bytes: Uint8Array): void {
    const whole = blobBytes(this.#serverDisk, hash);
    if (whole === null || bytes.length === 0 || bytes.length >= whole.length) return;
    this.ledger.recordPartialTransfer(sha256ContentHash(bytes));
  }

  /**
   * The retention double may remove this content. The store has the last word, and what it held
   * about the content at this moment is recorded here, by the kernel and never by a machine.
   */
  #retentionRemoves(vault: VaultId, hash: ContentHash): boolean {
    const revisions = retainedRevisionFacts(this.#serverDisk, vault, hash);
    if (!this.#store.releaseContent(vault, hash)) return false;
    this.ledger.recordRetentionRemoval({ contentHash: hash, revisions });
    this.#dirty = true;
    return true;
  }

  /**
   * Retention compacts the journal through the store, which decides what may go. Each entry that
   * went is recorded here, by the kernel and never by a machine, so the ledger judges it (FR-012).
   */
  #compactJournal(vault: VaultId): void {
    const before = [...this.#serverDisk.tables.entries.values()];
    if (this.#store.compact(vault) === 0) return;
    const kept = new Set(this.#serverDisk.tables.entries.values());
    for (const entry of before) {
      if (entry.vaultId !== vault || kept.has(entry)) continue;
      this.ledger.recordJournalCompaction({ seq: entry.seq, operationId: entry.operationId });
    }
    this.#dirty = true;
  }

  #reopenServer(ports: ServerPorts): ServerPorts {
    this.#store = this.#store.crash();
    this.#retention = this.#retention.crash();
    this.#evidence = this.#evidence.crash();
    this.#auth = this.#auth.crash();
    this.#guard = this.#guard.crash();
    // The crash ended the job that was running, so a rejection it answered is judged before the
    // harness changes the store it left (INV-8; seed 1237).
    if (this.#whileDown.length > 0) this.#observer.settleRejections(true);
    for (const change of this.#whileDown.splice(0)) this.#changeServerState(change);
    return ports;
  }

  #reopenDevice(name: DeviceId, ports: DevicePorts): DevicePorts {
    const rig = this.#rig(name);
    rig.store = rig.store.crash();
    rig.vault = rig.vault.crash();
    return ports;
  }

  /** Runs one durable call of a double, with any scripted crash inside it armed just before. */
  #durable<T>(node: NodeId, kind: string, call: () => T): T {
    this.#dirty = true;
    const inner = this.#takeInner(node, kind);
    inner?.arm();
    const value = call();
    // A crash scripted deeper than this call reached must not land in some later call.
    if (inner !== null && node === SERVER_NODE) this.#store.crashInsideNextWrite(NEVER_LANDS);
    return value;
  }

  #takeInner(node: NodeId, kind: string): InnerCrash | null {
    const arms = this.#inner.get(node) ?? [];
    const arm = arms.find((candidate) => candidate.kind === kind);
    if (arm === undefined) return null;
    arm.seen += 1;
    if (arm.seen < arm.occurrence) return null;
    arms.splice(arms.indexOf(arm), 1);
    return arm;
  }

  /**
   * Runs a plain-file step. An edit the schedule scripted with `landEditAfterCheck` lands inside
   * the step, after its check and before it replaces the file (SP-371), so when the store double
   * reports it landed, the ledger records it as the harness's disk change at this moment, before
   * the step's own write (G5). It is recorded even when a crash cuts the step short.
   */
  #withEditsAfterCheck<T>(step: PlainFileStep, call: () => T): T {
    const store = this.#store;
    const waiting = [step.fromPath, step.toPath].filter(
      (path): path is VaultPath =>
        path !== null &&
        this.#editsAfterCheck.has(path) &&
        store.hasEditAfterCheck(step.vaultId, path),
    );
    try {
      return call();
    } finally {
      for (const path of waiting) {
        if (store.hasEditAfterCheck(step.vaultId, path)) continue;
        const contentHash = this.#editsAfterCheck.get(path) as ContentHash;
        this.#editsAfterCheck.delete(path);
        this.ledger.recordDiskMutation({ path, disk: { kind: "file", contentHash } });
      }
    }
  }

  /** A plain-file step failed as the schedule scripted, so the ledger records it independently. */
  #notePlainFailure(step: PlainFileStep): void {
    const scripted = this.#plainFailures.find(
      (failure) =>
        failure.remaining > 0 &&
        (failure.path === null || failure.path === step.toPath || failure.path === step.fromPath),
    );
    const path = step.toPath ?? step.fromPath;
    if (scripted === undefined || path === null) return;
    scripted.remaining -= 1;
    this.ledger.recordPlainFailure({ path, seq: step.seq });
  }

  #serverCommit(chosen: CommitTransaction): CommitResult {
    const transaction = this.#withRestartSequence(chosen);
    const before = this.#serverDisk.tables;
    try {
      return this.#durable(SERVER_NODE, "commit", () => this.#storeCommit(transaction));
    } finally {
      // A crash can land after the flush, so what counts is whether the durable layer changed.
      if (this.#serverDisk.tables !== before) this.#afterServerCommit(transaction);
    }
  }

  /** The store double's commit, through a planted fault's wrapper when the run has one. */
  #storeCommit(transaction: CommitTransaction): CommitResult {
    const store = this.#store;
    const wrapper = this.#options.serverStoreCommit;
    if (wrapper === undefined) return store.commit(transaction);
    return wrapper((chosen) => store.commit(chosen), transaction, store, this.#serverDisk);
  }

  /** The server's own write to its plain files, which no later disk finding can be mistaken for. */
  #notePlainWrite(step: PlainFileStep): void {
    for (const path of [step.fromPath, step.toPath]) {
      if (path !== null) this.ledger.recordPlainWrite(path);
    }
  }

  #afterServerCommit(transaction: CommitTransaction): void {
    this.#snapshots.record(serverHead(this.#serverDisk), this.#serverDisk.tables);
    this.#observer.serverCommitted(transaction);
    if ((transaction.revisions ?? []).length > 0) {
      for (const rig of this.#rigs.values()) this.#noteFileLimit(rig);
    }
    const vault = this.#serverDisk.tables.vaults.get(SCRIPTED_VAULT);
    if (transaction.vaultUpdate !== undefined && vault !== undefined) {
      this.#evidence.commitJournal({
        epoch: this.#serverDisk.tables.meta.currentEpoch,
        vaults: [{ vault: SCRIPTED_VAULT, head: vault.head, headCheck: vault.headCheck }],
      });
    }
  }

  /**
   * A file whose current revision is live and larger than the device's scripted file limit is one
   * the device may hold only as a placeholder. The limit is the harness's own, so the ledger records
   * it as a cause naming that revision, its content and size, and the limit (G9). A cause ends as
   * soon as it no longer describes the file: another revision became current, the file was deleted,
   * or the limit changed. It is judged after every commit that adds revisions, after the limit
   * changes and after the server's store is replaced, always against the whole store.
   */
  #noteFileLimit(rig: DeviceRig): void {
    if (rig.fileLimitCauses.size === 0 && rig.maxFileSize === Number.POSITIVE_INFINITY) return;
    const current = currentRevisions(this.#serverDisk.tables.revisions.values());
    for (const [file, cause] of rig.fileLimitCauses) {
      const revision = current.get(file);
      const describes =
        revision !== undefined &&
        revision.revisionId === cause.revisionId &&
        revision.state === "live" &&
        cause.limit === rig.maxFileSize;
      if (describes) continue;
      this.ledger.endCause(cause);
      rig.fileLimitCauses.delete(file);
    }
    for (const revision of current.values()) {
      if (revision.state !== "live" || revision.size <= rig.maxFileSize) continue;
      if (rig.fileLimitCauses.has(revision.fileId)) continue;
      rig.fileLimitCauses.set(
        revision.fileId,
        this.ledger.recordFileLimit({
          device: rig.name,
          path: revision.path,
          file: revision.fileId,
          revisionId: revision.revisionId,
          contentHash: revision.contentHash,
          size: revision.size,
          limit: rig.maxFileSize,
        }),
      );
    }
  }

  #deviceCommit(rig: DeviceRig, transaction: DeviceTransaction): void {
    const before = rig.storeDisk.tables;
    // The store changes its tables in place, so the rows the observer reads are kept first.
    const prior = tablesBefore(before, transaction);
    const commits = rig.storeDisk.commits ?? 0;
    try {
      this.#durable(rig.name, "device-commit", () => rig.store.commit(transaction));
    } finally {
      if ((rig.storeDisk.commits ?? 0) !== commits || rig.storeDisk.tables !== before) {
        // A commit that made the store anew left the old tables untouched.
        const seen = rig.storeDisk.tables === before ? prior : before;
        this.#observer.deviceCommitted(rig.name, transaction, seen);
        noteReplacedTable(before.bindings, rig.storeDisk.tables.bindings, [
          ...(transaction.putBindings ?? []).map((binding) => binding.fileId),
          ...(transaction.removeBindings ?? []),
        ]);
      }
    }
  }

  /**
   * Applies an intent and logs what really happened to the vault. A file that left the vault and did
   * not land at a target the intent recorded is a removal, whatever the intent called itself. A move,
   * including one that finishes by removing its source because the target already holds the same
   * bytes, is not.
   */
  #applyIntent(rig: DeviceRig, intent: VaultIntent): IntentResult {
    const apply = () => this.#durable(rig.name, "vault-apply", () => rig.vault.applyIntent(intent));
    const hashOf = (bytes: Uint8Array) => this.#hashOfStored(bytes);
    const files = rig.vaultDisk.files;
    if (this.#memo !== NO_MEMO && files instanceof CountingMap) {
      // Only the files the intent touches can differ, so only those are read (vault-view.ts).
      return files.record(apply, (touched) => {
        this.#recordVaultChanges(rig, intent, recordedVaultBefore(files, touched, hashOf));
        this.#recordTornWrites(rig, intent);
      });
    }
    const before = fullVaultBefore(files, hashOf);
    try {
      return apply();
    } finally {
      this.#recordVaultChanges(rig, intent, before);
      this.#recordTornWrites(rig, intent);
    }
  }

  /**
   * Whether a move really carried the file to its target. A move onto a file already holding the
   * same bytes only removes the source, so it counts as a move only when a journaled change delivered
   * to this device moved that file there.
   */
  #movedTo(rig: DeviceRig, from: VaultPath, to: VaultPath, before: VaultBefore): boolean {
    return !before.has(to) || this.ledger.identity.deliveredMove(rig.name, from, to);
  }

  #recordVaultChanges(rig: DeviceRig, intent: VaultIntent, before: VaultBefore): void {
    const { temporary } = rig.vaultDisk;
    const landedMoves = new Set<VaultPath>();
    for (const [path, contentHash] of before.removed()) {
      const step = intent.steps?.find((candidate) => candidate.fromPath === path);
      const target = intent.action === "group-move" ? (step?.toPath ?? null) : intent.toPath;
      const landed = target === null ? null : localHash(rig.vaultDisk, target);
      if (
        target !== null &&
        (intent.action === "write" ? landed !== null : landed === contentHash) &&
        this.#movedTo(rig, path, target, before)
      ) {
        this.ledger.recordLocalMove({
          device: rig.name,
          fromPath: path,
          toPath: target,
          contentHash,
        });
        if (landed === contentHash) landedMoves.add(target);
      } else if (step?.temporaryPath != null && temporary.has(step.temporaryPath)) {
        rig.inTransit.set(step.temporaryPath, { path, contentHash });
        this.ledger.recordLocalMove({
          device: rig.name,
          fromPath: path,
          toPath: step.temporaryPath,
          contentHash,
        });
      } else {
        this.#logRemoval(rig, path, path, contentHash);
      }
    }
    for (const [temporaryPath, transit] of rig.inTransit) {
      if (temporary.has(temporaryPath)) continue;
      rig.inTransit.delete(temporaryPath);
      const step = transitStep(intent, temporaryPath);
      if (step !== undefined && localHash(rig.vaultDisk, step.toPath) === transit.contentHash) {
        this.ledger.recordLocalMove({
          device: rig.name,
          fromPath: temporaryPath,
          toPath: step.toPath,
          contentHash: transit.contentHash,
          originalPath: transit.path,
        });
        landedMoves.add(step.toPath);
      } else {
        this.#logRemoval(rig, temporaryPath, transit.path, transit.contentHash);
      }
    }
    for (const [path, file] of before.candidates()) {
      const contentHash = this.#hashOfStored(file.bytes);
      if (before.get(path) === contentHash || landedMoves.has(path)) continue;
      this.ledger.recordLocalWrite({ device: rig.name, path, contentHash });
    }
  }

  /**
   * The hash of bytes a vault double stores. The double stores a copy of what it is given and never
   * changes one in place, so each copy is hashed once.
   */
  #hashOfStored(bytes: Uint8Array): ContentHash {
    if (this.#memo === NO_MEMO) return sha256ContentHash(bytes);
    let known = this.#storedHashes.get(bytes);
    if (known === undefined) {
      known = sha256ContentHash(bytes);
      this.#storedHashes.set(bytes, known);
    }
    return known;
  }

  /**
   * How many of the vault's plain-file changes the server's durable store holds unapplied. The store
   * replaces its table on every write, so each table is counted once.
   */
  #pendingPlainChanges(): number {
    if (this.#memo === NO_MEMO) {
      return this.#store.plainChanges(SCRIPTED_VAULT).filter((change) => change.state === "pending")
        .length;
    }
    const table = this.#serverDisk.tables.pending;
    let known = this.#pendingCounts.get(table);
    if (known === undefined) {
      known = 0;
      for (const change of table.values()) {
        if (change.vaultId === SCRIPTED_VAULT && change.state === "pending") known += 1;
      }
      this.#pendingCounts.set(table, known);
    }
    return known;
  }

  /** `held` is where the ledger keeps the file, which a group move can park at a temporary path. */
  #logRemoval(rig: DeviceRig, held: VaultPath, path: VaultPath, contentHash: ContentHash) {
    const occupant = this.ledger.recordLocalRemoval(rig.name, held);
    rig.removals.push({
      at: this.ledger.stamp(),
      path,
      contentHash,
      logical: occupant?.logical ?? null,
      serverBytes: trueBlob(this.#serverDisk, contentHash),
    });
    this.#dirty = true;
  }

  /** A group move still at a temporary path when its device has gone quiet is never coming back. */
  #abandonTransits(): void {
    for (const rig of this.#rigs.values()) {
      if (!this.driver.isUp(rig.name)) continue;
      for (const [temporaryPath, transit] of rig.inTransit) {
        rig.inTransit.delete(temporaryPath);
        this.#logRemoval(rig, temporaryPath, transit.path, transit.contentHash);
      }
    }
  }

  /** Nothing is due, so whatever a job or an intent left unfinished is now final. */
  #atIdle(): void {
    this.#abandonTransits();
    this.#observer.settleRejections();
  }

  /** An empty prefix tore nothing, and its hash is the hash of every legitimately empty file. */
  #recordTornWrites(rig: DeviceRig, intent?: VaultIntent): void {
    const { torn } = rig.vaultDisk;
    for (const write of torn.slice(rig.tornSeen)) {
      if (write.hash === EMPTY_CONTENT_HASH) continue;
      const intended = intent?.action === "write" ? intent.contentHash : null;
      this.ledger.recordTornWriteOf(
        { device: rig.name, path: write.path, contentHash: write.hash },
        intended,
      );
    }
    rig.tornSeen = torn.length;
  }

  // Driving the run.

  /** The steps applied so far, as a schedule that replays this run. */
  schedule(): ScriptedSchedule {
    return {
      seed: this.seed,
      devices: this.devices,
      declared: [...this.#haltOn],
      ...(this.deferDeviceStart ? { deferDeviceStart: true } : {}),
      ...(this.#faultPlan === undefined ? {} : { faults: this.#faultPlan }),
      steps: [...this.#steps],
    };
  }

  /** The run stops as soon as this violation is found, and skips heal and settle. */
  haltOn(kind: ViolationKind): void {
    this.#haltOn.add(kind);
    if (this.#violations.some((violation) => violation.invariant === kind)) this.#halted = true;
  }

  /** True once the run has stopped at a declared violation. */
  get halted(): boolean {
    return this.#halted;
  }

  /** The violations found so far. */
  get violations(): readonly Violation[] {
    return [...this.#violations];
  }

  apply(step: ScriptedStep): void {
    if (this.#result !== null) throw new DriverUsageError("this run has finished");
    this.#steps.push(step);
    if (this.#halted) return;
    try {
      this.#perform(step);
    } catch (cause) {
      this.#refused.add(this.#steps.length - 1);
      throw cause;
    }
    this.#dirty = true;
    this.#checkpoint();
  }

  #perform(step: ScriptedStep): void {
    switch (step.kind) {
      case "seed":
        this.#performSeed(step);
        return;
      case "seed-server-commit": {
        const seeded = step.transaction.entry?.operationId;
        if (seeded !== undefined) this.ledger.identity.seedOperation(seeded);
        const receipt = this.#serverCommit(step.transaction);
        if (typeof receipt === "string") {
          throw new DriverUsageError(`the seed commit was ${receipt}`);
        }
        return;
      }
      case "seed-device-commit":
        this.#deviceCommit(this.#rig(step.device), step.transaction);
        return;
      case "seed-batch":
        for (const inner of step.steps) this.#performSeedBatchStep(inner);
        return;
      case "seed-server-creates":
        this.#seedServerCreates(step.creates);
        return;
      case "save":
        this.#userSave(step);
        return;
      case "delete":
        this.#userDelete(step.device, step.path);
        return;
      case "move":
        this.#userMove(step.device, step.fromPath, step.toPath, step.folder === true);
        return;
      case "scripted-folder-move":
        this.#scriptedFolderMove(step.device, step.members);
        return;
      case "evict":
        this.#evict(step.device, step.path);
        return;
      case "owner-action":
        this.#issueOwnerAction(step.action, step.target ?? null, step.base, step.head);
        return;
      case "server-origin-change":
        this.#issueServerOriginChange(step);
        return;
      case "start-device":
        this.#rig(step.device);
        this.driver.startNode(step.device);
        return;
      case "wipe-device":
        this.#wipeDevice(step.device);
        return;
      case "lose-device-store-part":
        this.#loseStorePart(step.device, step.store);
        return;
      case "clone-device":
        this.#scriptedClone(step.source, step.target);
        return;
      case "save-device-store":
        this.#savedStores.set(
          step.label,
          cloneDeviceTables(this.#rig(step.device).storeDisk.tables),
        );
        return;
      case "restore-device-store":
        this.#restoreStore(step.device, step.label);
        return;
      case "pair-again":
        this.#pairAgain(step.device);
        return;
      case "copy-paths-occupied":
        this.#serverCopyPaths.setOccupied(step.occupied);
        return;
      case "rollback-server":
        this.#rollbackServer(step.toSeq);
        return;
      case "restore-server":
        if (this.driver.isUp(SERVER_NODE)) this.driver.crash(SERVER_NODE, "drop");
        this.#changeServerState({
          kind: "restore-older-journal",
          toSeq: step.toSeq,
          evidence: step.evidence,
        });
        return;
      case "server-state":
        if (this.driver.isUp(SERVER_NODE)) {
          throw new DriverUsageError("the server must be down for its state to be changed");
        }
        // The doubles reopened at the crash, so the change is made now, as a fault's is then.
        this.#changeServerState(step.change);
        return;
      case "app-state":
        this.driver.injectDevice(step.device, { kind: "app-state", state: step.state });
        return;
      case "user-choice":
        this.#userChoice(step.device, step.choice);
        return;
      case "arm-crash":
        this.#armCrash(step);
        return;
      case "crash":
        this.driver.crash(step.node, step.outbound ?? "drop");
        return;
      case "restart":
        this.driver.restart(step.node);
        return;
      case "network-fault":
        this.driver.network.script(step.selector, step.fault);
        return;
      case "hint-channel":
        this.driver.network.setHintChannel(step.device, step.state);
        return;
      case "selective-sync": {
        const rig = this.#rig(step.device);
        // A folder excluded before and after the change was excluded all along: its rule goes on.
        const wanted = new Set(step.excludedFolders.map((folder) => `${folder}/`));
        for (const cause of rig.selectiveSyncCauses.splice(0)) {
          if (wanted.delete(cause.pathRule)) rig.selectiveSyncCauses.push(cause);
          else this.ledger.endCause(cause);
        }
        for (const pathRule of wanted) {
          rig.selectiveSyncCauses.push(
            this.ledger.recordSelectiveSyncRule({ device: rig.name, pathRule }),
          );
        }
        rig.selectiveSync.setRules({ excludedFolders: step.excludedFolders });
        this.driver.injectDevice(step.device, { kind: "selective-sync-changed" });
        return;
      }
      case "device-file-limit": {
        const rig = this.#rig(step.device);
        if (this.driver.isUp(step.device)) {
          throw new DriverUsageError(`device ${step.device} must be down to change its file limit`);
        }
        rig.maxFileSize = step.maxFileSize ?? Number.POSITIVE_INFINITY;
        this.#noteFileLimit(rig);
        return;
      }
      case "device-unrepresentable": {
        const rig = this.#rig(step.device);
        if (this.driver.isUp(step.device)) {
          throw new DriverUsageError(
            `device ${step.device} must be down to change the paths it can represent`,
          );
        }
        for (const cause of rig.unrepresentableCauses) this.ledger.endCause(cause);
        rig.unrepresentable = new Set(step.paths);
        rig.unrepresentableCauses = step.paths.map((path) =>
          this.ledger.recordDeviceCapability({
            device: rig.name,
            itemKind: "quarantine",
            path,
            file: null,
          }),
        );
        return;
      }
      case "device-protocol-versions": {
        const rig = this.#rig(step.device);
        if (this.driver.isUp(step.device)) {
          throw new DriverUsageError(
            `device ${step.device} must be down to change its protocol versions`,
          );
        }
        rig.protocolVersions = [...step.versions];
        return;
      }
      case "settle":
        this.#drive(() => this.#settled(this.#nothingMoreDue()));
        this.#atIdle();
        return;
      case "settle-until": {
        const wireFrom = this.#wire.length;
        this.#drive(
          () => this.#holds(step.condition, wireFrom) || this.#settled(this.#nothingMoreDue()),
        );
        return;
      }
      case "advance":
        this.#advance(step.ms);
        return;
      case "advance-until-busy": {
        let seen = 0;
        this.#advance(step.ms, () => {
          if (this.#isAt(step.device, step.work)) seen++;
          return seen >= step.nth;
        });
        return;
      }
      default:
        step satisfies never;
    }
  }

  /** One step of a `seed-batch`, performed as the same step on its own would be. */
  #performSeedBatchStep(step: SeedBatchStep): void {
    switch (step.kind) {
      case "seed":
      case "seed-server-commit":
      case "seed-device-commit":
      case "seed-server-creates":
        this.#perform(step);
        return;
      default:
        throw new DriverUsageError(
          `a seed batch holds only seeding steps, not ${(step as { kind: string }).kind}`,
        );
    }
  }

  /**
   * Places seeded creates in the server's tables in one write, then has the ledger see each commit
   * and plain-file write in order, as `seed-server-commit` and `applyPlainFile` would. The store
   * opens again over the new tables, as it does over a restored copy, so its next write builds on
   * them. The table history keeps the copy at the last head only.
   */
  #seedServerCreates(creates: readonly SeededCreate[]): void {
    if (creates.length === 0) return;
    const store = this.#store;
    const placed = placeSeededCreates(
      this.#serverDisk.tables,
      creates,
      (path) => store.userRead(SCRIPTED_VAULT, path) !== null,
    );
    for (const create of creates) {
      if (create.transaction.vault !== SCRIPTED_VAULT) {
        throw new DriverUsageError("seeded creates go to the scripted vault only");
      }
    }
    this.#dirty = true;
    this.#serverDisk.tables = placed.tables;
    const { counters } = this.#serverDisk;
    counters.journal += placed.counted;
    counters.revisions += placed.counted;
    counters.files += placed.counted;
    counters.positions += placed.counted;
    counters.operations += placed.counted;
    this.#writePlainFilesOnce(store, placed.plainFiles);
    this.#store = store.reopen();
    for (const create of creates) {
      const { transaction } = create;
      const operationId = transaction.entry?.operationId;
      if (operationId !== undefined) this.ledger.identity.seedOperation(operationId);
      this.#observer.serverCommitted(transaction);
      for (const change of transaction.pendingPlain ?? []) this.#notePlainWrite(change);
    }
    // What `#afterServerCommit` does after each commit, once for the state after the last.
    this.#snapshots.record(serverHead(this.#serverDisk), this.#serverDisk.tables);
    for (const rig of this.#rigs.values()) this.#noteFileLimit(rig);
    const vault = this.#serverDisk.tables.vaults.get(SCRIPTED_VAULT);
    if (vault !== undefined) {
      this.#evidence.commitJournal({
        epoch: this.#serverDisk.tables.meta.currentEpoch,
        vaults: [{ vault: SCRIPTED_VAULT, head: vault.head, headCheck: vault.headCheck }],
      });
    }
  }

  /**
   * Writes and flushes each seeded plain file through the store, and flushes each directory once at
   * the end instead of after every file, which would cost time growing with the square of the
   * vault. Nothing reads the storage in between, so what is durable afterwards is the same.
   */
  #writePlainFilesOnce(
    store: InMemoryServerStore,
    files: readonly { readonly path: VaultPath; readonly bytes: Uint8Array }[],
  ): void {
    const storage = this.#serverDisk.ownedStorage;
    if (storage === null) {
      for (const file of files) store.userWrite(SCRIPTED_VAULT, file.path, file.bytes);
      return;
    }
    const directories = new Set<string>();
    const flushDirectory = storage.flushDirectory;
    storage.flushDirectory = (directory: string) => {
      directories.add(directory);
    };
    try {
      for (const file of files) store.userWrite(SCRIPTED_VAULT, file.path, file.bytes);
    } finally {
      storage.flushDirectory = flushDirectory;
    }
    for (const directory of directories) storage.flushDirectory(directory);
  }

  #seedDouble(target: SeedTarget): object {
    switch (target.double) {
      case "server-store":
        return this.#store;
      case "retention":
        return this.#retention;
      case "auth":
        return this.#auth;
      case "guard":
        return this.#guardScript;
      case "device-store":
        return this.#rig(target.device).store;
      case "device-vault":
        return this.#rig(target.device).vault;
      case "restore-evidence":
        return this.#evidence;
    }
  }

  #performSeed(step: Extract<ScriptedStep, { kind: "seed" }>): unknown {
    const double = this.#seedDouble(step.target);
    const method = Reflect.get(double, step.method, double) as (...args: unknown[]) => unknown;
    if (step.target.double === "retention") this.#noteRetentionSeed(step.method, step.args);
    // A seed of the retention double or the server's store changes the server's records outside
    // any lane job, so no rejection is judged by it (INV-8, `harnessChanges`).
    const outsideLane = step.target.double === "retention" || step.target.double === "server-store";
    const apply = (): unknown => Reflect.apply(method, double, [...step.args]);
    const value = outsideLane ? this.#observer.harnessChanges(apply) : apply();
    if (step.target.double === "device-store" && step.method === "stage") {
      this.#noteStaged(this.#rig(step.target.device), step.args[0] as ContentHash);
    }
    if (step.target.double === "server-store") this.#noteStoreSeed(step.method, step.args, value);
    return value;
  }

  /** What the schedule told the retention double to do, as the ledger's own record of it. */
  #noteRetentionSeed(method: string, args: readonly unknown[]): void {
    const { ledger } = this;
    switch (method) {
      case "runMaintenance":
        ledger.recordRetentionWindow();
        return;
      case "pin":
        ledger.recordPin(args[1] as ContentHash);
        return;
      case "addUndoPoint":
        ledger.recordUndoPointCreated({
          undoPoint: args[1] as string,
          neededRevisions: args[2] as readonly RevisionId[],
        });
        return;
      case "deleteUndoPoint":
        ledger.recordOwnerAction({ action: "delete-undo-point", target: args[1] as string });
        ledger.recordUndoPointDeleted(args[1] as string);
        return;
      default:
    }
  }

  /** The schedule changed the server's disk or floor, outside anything a machine did. */
  #noteStoreSeed(method: string, args: readonly unknown[], value: unknown): void {
    // The server's own write of a plain file, made by the real store for a seeded entry.
    if (method === "applyPlainFile" && (value as { kind?: unknown } | null)?.kind === "applied") {
      this.#notePlainWrite(args[0] as PlainFileStep);
    }
    if (method === "setRetentionFloor") this.ledger.recordRetentionFloor(args[1] as Seq);
    if (method === "failPlainFile") {
      const options = (args[1] ?? {}) as { path?: VaultPath; times?: number };
      this.#plainFailures.push({ path: options.path ?? null, remaining: options.times ?? 1 });
    }
    if (method === "landEditAfterCheck") {
      this.#editsAfterCheck.set(args[1] as VaultPath, sha256ContentHash(args[2] as Uint8Array));
    }
    if (method === "userWrite") {
      this.ledger.recordDiskMutation({
        path: args[1] as VaultPath,
        disk: { kind: "file", contentHash: sha256ContentHash(args[2] as Uint8Array) },
      });
    }
    if (method === "userRemove") {
      this.ledger.recordDiskMutation({ path: args[1] as VaultPath, disk: { kind: "absent" } });
    }
  }

  /** Applies a seeding step and hands back what the double answered. */
  #applySeed(step: Extract<ScriptedStep, { kind: "seed" }>): unknown {
    if (this.#result !== null) throw new DriverUsageError("this run has finished");
    this.#steps.push(step);
    if (this.#halted) return undefined;
    const value = this.#performSeed(step);
    this.#dirty = true;
    this.#checkpoint();
    return value;
  }

  /** A double whose seeding methods are schedule steps, so a seeded run can be replayed (M-9). */
  #seedable<T extends object>(target: SeedTarget, current: () => T): T {
    const seeding = SEED_METHODS[target.double];
    return new Proxy({} as T, {
      get: (_shell, property) => {
        const double = current();
        const value = Reflect.get(double, property, double) as unknown;
        if (typeof value !== "function") return value;
        if (typeof property === "string" && seeding.includes(property)) {
          return (...args: unknown[]) =>
            this.#applySeed({ kind: "seed", target, method: property, args });
        }
        return value.bind(double);
      },
    });
  }

  /**
   * The double reports every user action as it happens, so a script that reaches the vault double
   * directly is recorded exactly like one that goes through a step (G1).
   */
  #userAction(device: DeviceId, action: VaultUserAction): void {
    const { ledger } = this;
    switch (action.kind) {
      case "save":
        ledger.recordUserSave({
          device,
          path: action.path,
          contentHash: action.contentHash,
          derivedFromHash: this.#rig(device).saveDerived === "local" ? action.priorHash : null,
          priorLocalHash: action.priorHash,
        });
        break;
      case "delete":
        ledger.recordUserDelete({ device, path: action.path, localHash: action.localHash });
        break;
      case "rename": {
        const leavesSyncedSet = this.#leavesSyncedSet(device, action.toPath);
        const moved = leavesSyncedSet ? this.localBytes(device, action.toPath) : null;
        ledger.recordUserMove({
          device,
          fromPath: action.fromPath,
          toPath: action.toPath,
          leavesSyncedSet,
          localHash: moved === null ? null : sha256ContentHash(moved),
        });
        break;
      }
      case "seed":
        ledger.recordSeedFile({ device, path: action.path, contentHash: action.contentHash });
        break;
      default:
        action satisfies never;
    }
    this.#dirty = true;
  }

  /**
   * A move takes a file out of the synced set when the path interface reports its target outside
   * the vault's synced set, or the device's own selective-sync rules exclude it (FR-045, SP-115).
   * The rule is the one the device's capabilities apply, so the ledger and the device agree.
   */
  #leavesSyncedSet(device: DeviceId, toPath: VaultPath): boolean {
    const paths = this.#pathsOf(device);
    if (!paths.inSyncedSet(toPath)) return true;
    const rules = this.#rig(device).selectiveSync.selectiveSyncRules();
    return rules.excludedFolders.some(
      (folder) => paths.sameKey(folder, toPath) || paths.isAncestor(folder, toPath),
    );
  }

  #userSave(step: Extract<ScriptedStep, { kind: "save" }>): void {
    const rig = this.#rig(step.device);
    rig.saveDerived = step.derived;
    rig.vault.userSave(step.path, step.content);
    rig.saveDerived = "local";
    this.#pumpVault(rig, false);
  }

  #userDelete(device: DeviceId, path: VaultPath): void {
    const rig = this.#rig(device);
    rig.vault.userDelete(path);
    this.#pumpVault(rig, false);
  }

  #userMove(device: DeviceId, fromPath: VaultPath, toPath: VaultPath, folder: boolean): void {
    const rig = this.#rig(device);
    if (folder) rig.vault.userRenameFolder(fromPath, toPath);
    else rig.vault.userRename(fromPath, toPath);
    this.#pumpVault(rig, false);
  }

  #scriptedFolderMove(
    device: DeviceId,
    members: Extract<ScriptedStep, { kind: "scripted-folder-move" }>["members"],
  ): void {
    if (this.driver.isUp(device)) {
      throw new DriverUsageError(`device ${device} must be down to script a folder move`);
    }
    const rig = this.#rig(device);
    const snapshot = rig.store.load();
    if ("kind" in snapshot) throw new DriverUsageError(`device ${device} has lost its store`);
    const files = rig.vaultDisk.files;
    const sources = new Set(members.map((m) => m.fromPath));
    const moving = members.map((member) => {
      const binding = snapshot.bindings.find(
        (b) => b.tombstone !== true && b.pending === null && b.path === member.fromPath,
      );
      const stored = files.get(member.fromPath);
      if (binding === undefined || stored === undefined) {
        throw new DriverUsageError(`device ${device} holds no synced file at ${member.fromPath}`);
      }
      if (files.has(member.toPath) && !sources.has(member.toPath)) {
        throw new DriverUsageError(`${member.toPath} is occupied`);
      }
      return { ...member, binding, stored };
    });
    // The vault: every member leaves its source, then arrives at its target, with no vault event.
    for (const m of moving) files.delete(m.fromPath);
    for (const m of moving) files.set(m.toPath, m.stored);
    // The ledger: the user's own move of each member. Each passes through a name of its own first,
    // as a user making a swap by hand would, so no member is taken for the file at its target.
    const asides = moving.map((m, index) => `${m.fromPath}.scripted-move-${index}` as VaultPath);
    moving.forEach((m, index) => {
      this.ledger.recordUserMove({
        device,
        fromPath: m.fromPath,
        toPath: asides[index] as VaultPath,
        leavesSyncedSet: false,
      });
    });
    moving.forEach((m, index) => {
      this.ledger.recordUserMove({
        device,
        fromPath: asides[index] as VaultPath,
        toPath: m.toPath,
        leavesSyncedSet: this.#leavesSyncedSet(device, m.toPath),
      });
    });
    // The device: one queued folder move, and each binding at its member's target, in one commit.
    this.#scriptedMoves += 1;
    const position = snapshot.queue.reduce((max, item) => Math.max(max, item.position + 1), 0);
    const { paths } = this.#config;
    const item: QueueItem = {
      operationId: operationIdFromBytes(
        sha256(utf8Encode(`scripted-folder-move:${device}:${this.#scriptedMoves}`)).slice(0, 16),
      ),
      position: toSafeCount(position),
      kind: "folder-move",
      status: "recorded",
      target: {
        kind: "members",
        members: moving.map((m) => ({
          target: { kind: "file", file: m.binding.fileId },
          base: m.binding.base,
          toPath: m.toPath,
          derivedFromPath: m.fromPath,
        })),
      },
      base: null,
      contentHash: null,
      contentSize: null,
      deviceVersionHash: null,
      deviceVersionSize: null,
      derivedFromHash: null,
      derivedFromPath: null,
      staleRounds: toSafeCount(0),
      movedOutOfSyncedSet: false,
      fromQueuedOperation: false,
    };
    this.#deviceCommit(rig, {
      putQueue: [item],
      putBindings: moving.map((m) => ({
        ...m.binding,
        path: m.toPath,
        canonicalKey: paths.canonicalKey(m.toPath),
      })),
    });
  }

  #evict(device: DeviceId, path: VaultPath): void {
    const rig = this.#rig(device);
    const occupant = this.ledger.identity.occupant(device, path);
    const file = occupant === null ? null : this.ledger.identity.fileOf(occupant.logical);
    rig.vault.evict(path);
    if (file !== null) this.ledger.recordScriptedDisappearance({ device, path, file });
  }

  /** The harness makes an owner decision, on the record, before the server can act on it (G7). */
  #issueOwnerAction(
    action: OwnerActionKind,
    target: string | null,
    base?: RevisionId | null,
    head?: Seq | null,
  ): void {
    this.ledger.recordOwnerAction({ action, target, ...this.#findingNamed(action, target) });
    this.#correlation += 1;
    const seen =
      action === "restore-file" ? { base: base === undefined ? this.#seenBase(target) : base } : {};
    this.driver.injectServer({
      kind: "owner-action",
      correlation: `owner-${this.#correlation}`,
      action: { action, vault: SCRIPTED_VAULT, target, ...seen, ...this.#seenHead(action, head) },
    });
  }

  /**
   * The revision the owner sees as the current one of the file a `restore-file` names, read from
   * the server's durable tables when the owner acts (FR-038). Null when no such revision exists.
   */
  #seenBase(target: string | null): RevisionId | null {
    const tables = this.#serverDisk.tables;
    let file: FileId | null = null;
    for (const revision of tables.revisions.values()) {
      if (revision.revisionId === target) file = revision.fileId;
    }
    if (file === null) return null;
    for (const record of tables.files.values()) {
      if (record.fileId === file) return record.latestRevision;
    }
    return null;
  }

  /**
   * The head a `restore-vault` carries: the one the step names, or the flushed head the owner sees
   * when acting, read from the server's durable tables (FR-126, decision V).
   */
  #seenHead(action: OwnerActionKind, head: Seq | null | undefined): { head?: Seq | null } {
    if (action !== "restore-vault") return {};
    return { head: head === undefined ? serverHead(this.#serverDisk) : head };
  }

  /** The path of the finding a `use-disk-version` names by its ID, as the owner sees it listed. */
  #findingNamed(action: OwnerActionKind, target: string | null): { findingPath?: VaultPath } {
    if (action !== "use-disk-version" || target === null) return {};
    const named = this.#store
      .findingRecords(SCRIPTED_VAULT)
      .find((record) => record.findingId === target);
    return named === undefined ? {} : { findingPath: named.path };
  }

  /** The workload issues a web, API or disk-watcher change, on the record (G5). */
  #issueServerOriginChange(step: Extract<ScriptedStep, { kind: "server-origin-change" }>): void {
    const { change } = step;
    const base = change.origin === "disk-watcher" ? null : change.base;
    const record = this.ledger.recordServerOriginChange({
      origin: change.origin,
      action: change.origin === "disk-watcher" ? "edit" : change.action,
      path: change.path,
      base,
      contentHash: step.content === undefined ? null : sha256ContentHash(step.content),
      toPath: step.toPath ?? null,
    });
    if (change.origin !== "disk-watcher" && change.action === "delete") {
      // A delete with no base, or at an empty path, names nothing the owner saw (SP-311).
      if (record.file !== null && base !== null) {
        this.ledger.recordServerOriginDelete({
          origin: change.origin,
          file: record.file,
          observedRevision: base,
        });
      }
    }
    this.#correlation += 1;
    // A web or API change carries what it really is: its bytes, and where a move takes the file.
    const carried: ServerOriginChange =
      change.origin === "disk-watcher"
        ? change
        : {
            ...change,
            ...(step.content === undefined ? {} : { content: step.content }),
            ...(step.toPath === undefined ? {} : { toPath: step.toPath }),
          };
    this.driver.injectServer({
      kind: "server-origin-change",
      correlation: `origin-${this.#correlation}`,
      change: carried,
    });
  }

  /** The device goes down and everything in its store is gone. Only `restart` brings it back. */
  #wipeDevice(device: DeviceId): void {
    if (this.driver.isUp(device)) this.driver.crash(device, "drop");
    this.#destroyStore(device);
  }

  /**
   * The device goes down and one logical store is lost, the others keeping their data. The store
   * then no longer loads (`lost`), and the device's next commit creates a new store, so nothing it
   * held survives for the device: the ledger records the loss as it records a destroyed store,
   * with the same local files and store hashes, which is what INV-7's exemptions judge.
   */
  #loseStorePart(device: DeviceId, store: DeviceLogicalStore): void {
    if (this.driver.isUp(device)) this.driver.crash(device, "drop");
    const rig = this.#rig(device);
    // A copy in new tables, so a reader of the tables reads them in full (`keyedSortedRows`).
    const kept = cloneDeviceTables(rig.storeDisk.tables);
    this.#destroyStore(device);
    rig.storeDisk.tables = kept;
    new InMemoryDeviceStore(rig.storeDisk).loseLogicalStore(store);
    this.#dirty = true;
  }

  /** Destroys the store of a device that is down, on the record (`device-state-loss`). */
  #destroyStore(device: DeviceId): void {
    const rig = this.#rig(device);
    const { staged, queue } = rig.storeDisk.tables;
    const queued = [...queue.values()].flatMap((item) => [
      item.contentHash,
      item.deviceVersionHash,
    ]);
    const storeHashes = new Set<ContentHash>(staged.keys());
    for (const hash of queued) if (hash !== null) storeHashes.add(hash);
    this.ledger.recordStoreDestroyed({
      device,
      localFiles: [...rig.vaultDisk.files.keys()].map((path) => ({
        path,
        contentHash: localHash(rig.vaultDisk, path) as ContentHash,
      })),
      storeHashes: [...storeHashes],
      serverDurableHashes: readTrueServer(
        this.#serverDisk,
        this.#store,
        this.ledger,
        this.#memo,
      ).blobs.map((blob) => blob.contentHash),
    });
    rig.storeDisk.tables = newDeviceDisk().tables;
    this.#dirty = true;
  }

  /**
   * Copies a device's durable store, vault and identity onto a device that has never started
   * (`device-clone`). Only the durable layers are copied, as an image of the machine would hold
   * them. Each copied file is a file already in the target's vault when it starts, on the record.
   */
  #cloneDevice(source: DeviceId, target: DeviceId): void {
    const from = this.#rig(source);
    const to = this.#rig(target);
    to.storeDisk.tables = cloneDeviceTables(from.storeDisk.tables);
    this.ledger.recordClonedStore(target, to.storeDisk.tables.bindings.values());
    this.ledger.recordClonedQueue(source, target, to.storeDisk.tables.queue.values());
    for (const [path, file] of from.vaultDisk.files) to.vault.seedFile(path, file.bytes);
    const token = from.identity.token();
    if (token !== null) to.identity.pair(token);
    this.#dirty = true;
  }

  /** A scripted `device-clone`: only onto a device that has never started, which then starts. */
  #scriptedClone(source: DeviceId, target: DeviceId): void {
    if (this.driver.incarnationOf(target) !== 0) {
      throw new DriverUsageError(`${target} has already started, so it cannot be a clone`);
    }
    this.#cloneDevice(source, target);
    this.driver.startNode(target);
  }

  /**
   * A down device's store is replaced by an older copy. The store it had is destroyed on the
   * record, as a lost state is, so content only that store held may be lost (FR-063).
   */
  #restoreStore(device: DeviceId, label: string): void {
    const saved = this.#savedStores.get(label);
    if (saved === undefined) throw new DriverUsageError(`no device store was saved as ${label}`);
    if (this.driver.isUp(device)) {
      throw new DriverUsageError(`${device} must be down for its store to be restored`);
    }
    this.#destroyStore(device);
    this.#rig(device).storeDisk.tables = cloneDeviceTables(saved);
    this.#dirty = true;
  }

  /**
   * Pairing again issues a token for a new device identity, which the server has no record of, and
   * the device starts with no store, so its first sync is a reconcile that names no lineage.
   */
  #pairAgain(device: DeviceId): void {
    if (this.driver.isUp(device)) {
      throw new DriverUsageError(`${device} must be down to be paired again`);
    }
    const identity = `${device}~${this.#pairedAgain.size + 1}` as DeviceId;
    this.#pairedAgain.set(identity, device);
    this.#destroyStore(device);
    this.#rig(device).identity.pair(this.#auth.tokenFor(identity, SCRIPTED_VAULT));
  }

  /** The server goes down and comes back from the copy of its store taken at this head. */
  #rollbackServer(toSeq: Seq): void {
    if (this.#snapshots.at(toSeq) === undefined) {
      throw new DriverUsageError(`no copy of the store exists at ${toSeq}`);
    }
    if (this.driver.isUp(SERVER_NODE)) this.driver.crash(SERVER_NODE, "drop");
    // The paths the journal held live just before the restore: the plain files were in step with it.
    const liveBefore = this.#livePaths(this.#serverDisk.tables);
    const copy = this.#restoreServerState(toSeq);
    // The store reopened at the crash, over the tables the copy replaced. It opens again over the
    // copy, so its first write builds on what was restored, not on what was lost.
    this.#store = this.#store.reopen();
    this.#recordDiskLeftByRollback(copy, liveBefore);
  }

  /** The paths where the journal's current revision of a file is live. */
  #livePaths(tables: ServerStoreDisk["tables"]): Set<VaultPath> {
    const live = new Set<VaultPath>();
    for (const revision of currentRevisions(tables.revisions.values()).values()) {
      if (revision.state === "live") live.add(revision.path);
    }
    return live;
  }

  /**
   * A rollback puts back the server's tables and leaves its plain files as they are, as when only
   * the database was copied back. A plain file whose content the restored journal never held for a
   * file at that path now differs from the journal exactly as a disk change would, and the rollback
   * step made that difference, so it is recorded as the harness's disk change at this moment. The
   * server's disk check may then commit it once as a "server disk" revision (constitution, Checking
   * the disk: a genuine edit or new file), and the ledger explains that one revision (G5). Content
   * the restored journal holds for a file at that path, current or earlier, is not recorded: it is
   * no difference, or a restored old copy, which must never become a revision.
   *
   * The opposite difference is recorded too (seed 7): a path where the restored journal's current
   * revision is live and the disk holds no plain file, although the journal just before the restore
   * held nothing live there. The plain file had left the disk with a commit the rollback then took
   * out of the journal, so the rollback step made the difference, and the server's disk check
   * rightly reports the file as missing. A path the journal already held live while its plain file
   * was absent is no difference the rollback made, and is not recorded.
   */
  #recordDiskLeftByRollback(
    copy: ServerStoreDisk["tables"],
    liveBefore: ReadonlySet<VaultPath>,
  ): void {
    const revisions = [...copy.revisions.values()];
    const onDisk = new Set(this.#store.plainPaths(SCRIPTED_VAULT));
    for (const revision of currentRevisions(revisions).values()) {
      if (revision.state !== "live" || onDisk.has(revision.path) || liveBefore.has(revision.path)) {
        continue;
      }
      this.ledger.recordDiskMutation({ path: revision.path, disk: { kind: "absent" } });
    }
    for (const path of this.#store.plainPaths(SCRIPTED_VAULT)) {
      const held = this.#store.userRead(SCRIPTED_VAULT, path);
      if (held === null) continue;
      const contentHash = sha256ContentHash(held);
      const files = new Set(revisions.filter((r) => r.path === path).map((r) => r.fileId));
      if (revisions.some((r) => files.has(r.fileId) && r.contentHash === contentHash)) continue;
      const continues =
        this.#leftByRemovedFile(revisions, path, contentHash) ??
        this.#stillLeftByRemovedFile(revisions, path, contentHash) ??
        {};
      this.ledger.recordDiskMutation({ path, disk: { kind: "file", contentHash }, ...continues });
    }
  }

  /**
   * The server file the rollback just removed whose latest revision was live at exactly this path
   * with exactly these bytes, when the restored copy holds nothing of it: the plain file it left is
   * that file's, so a disk-check commit of it continues the file (INV-2). Other bytes, another path,
   * a file the copy still holds, or more than one such file continue nothing.
   */
  #leftByRemovedFile(
    kept: readonly { readonly fileId: FileId }[],
    path: VaultPath,
    contentHash: ContentHash,
  ): { continues: FileId } | null {
    const rollback = this.ledger.log.rollbacks.at(-1);
    const latest = new Map<FileId, NonNullable<ReturnType<GhostLedger["revision"]>>>();
    for (const id of rollback?.removedRevisions ?? []) {
      const revision = this.ledger.revision(id);
      if (revision === null || kept.some((r) => r.fileId === revision.file)) continue;
      const known = latest.get(revision.file)?.ordinal ?? -1;
      if (known < revision.ordinal) latest.set(revision.file, revision);
    }
    const left = [...latest.values()].filter(
      (r) => r.state === "live" && r.path === path && r.contentHash === contentHash,
    );
    return left.length === 1 && left[0] !== undefined ? { continues: left[0].file } : null;
  }

  /**
   * The same for a plain file an earlier rollback left (`#leftByRemovedFile`) that stands there still
   * when the server is restored once more before its disk check committed it (seeds 4957, 5037 and
   * 5387): it is that removed file's yet, when the restored copy holds nothing of the file and neither
   * the harness nor the server's plain-file layer changed the path since.
   */
  #stillLeftByRemovedFile(
    kept: readonly { readonly fileId: FileId }[],
    path: VaultPath,
    contentHash: ContentHash,
  ): { continues: FileId } | null {
    const file = this.ledger.diskStillLeftByRollback(path, contentHash);
    if (file === null || kept.some((r) => r.fileId === file)) return null;
    return { continues: file };
  }

  /**
   * While the server is down, its store comes back from the copy taken at this head. The secret of
   * the copy's generation comes back with it (FR-010), and a
   * `restart-gap-collide` source may choose the restored server's next sequence. Returns the copy.
   */
  #restoreServerState(toSeq: Seq): ServerStoreDisk["tables"] {
    const copy = this.#snapshots.at(toSeq);
    if (copy === undefined) throw new DriverUsageError(`no copy of the store exists at ${toSeq}`);
    const { tables } = this.#serverDisk;
    const lost = [...tables.entries.values()]
      .filter((entry) => entry.vaultId === SCRIPTED_VAULT && entry.seq > toSeq)
      .map((entry) => entry.seq);
    // The store keys a revision by its vault and ID, so the keys are compared, never a bare ID.
    const removed = [...tables.revisions]
      .filter(([key]) => !copy.revisions.has(key))
      .map(([, revision]) => revision);
    const kept = new Set([...copy.revisions.values()].map((revision) => revision.contentHash));
    const hashes = new Set(removed.map((revision) => revision.contentHash));
    const removedHashes = [...hashes]
      .filter((hash) => !kept.has(hash))
      .map((contentHash) => ({ contentHash, holders: this.#holdersOf(contentHash) }));
    this.ledger.recordRollback({
      removedRevisions: removed.map((revision) => revision.revisionId),
      removedHashes,
      removedUndoPoints: [...tables.undoPoints.keys()].filter((id) => !copy.undoPoints.has(id)),
    });
    this.#serverDisk.tables = copy;
    // No secret replacement is pending in a copy, because startup records one before any commit.
    delete this.#serverDisk.replacedSecretGeneration;
    this.#crypto = this.#secrets.get(copy.meta.secretGeneration) ?? this.#crypto;
    this.#dirty = true;
    // The rollback can bring back an older revision as a file's current one, or remove the file.
    for (const rig of this.#rigs.values()) this.#noteFileLimit(rig);
    const restoredHead = copy.vaults.get(SCRIPTED_VAULT)?.head ?? toSeq;
    this.#floorBackTo(restoredHead);
    const reachable = reachableLostSequences(lost, restoredHead);
    this.#restartSeq = null;
    for (const source of this.#restartSequences) {
      this.#restartSeq = source.choose(reachable) ?? this.#restartSeq;
    }
    return copy;
  }

  /**
   * The retention floor never stands above the head: position records are kept from the floor to
   * the head (FR-010, data-model 2.5). The floor comes from the retention interface, outside the
   * store's tables, so a restored older store does not bring its floor back by itself, and a floor
   * left above the restored head would make every cursor, and every cold-start snapshot, expired
   * for ever (seed 477, `no-quiescence`). The retention double goes back to the highest floor it set
   * that the restored head reaches, as it stood when the copy was taken. A floor at or below the
   * restored head stays.
   */
  #floorBackTo(head: Seq): void {
    const floor = this.#retention.floor(SCRIPTED_VAULT);
    if (floor <= head) return;
    let back = 0n as Seq;
    for (const record of this.ledger.log.retentionFloors) {
      if (record.floor <= head && record.floor > back) back = record.floor;
    }
    this.#retention.startEpoch(SCRIPTED_VAULT, back);
  }

  // Restore faults (FR-110).

  /** What the restore fault types see and change of the server's durable state. */
  #serverStateHooks(): ServerStateHooks {
    return {
      olderHeads: () => {
        const head = serverHead(this.#serverDisk);
        const heads = [...this.#serverDisk.tables.entries.values()]
          .filter((entry) => entry.vaultId === SCRIPTED_VAULT && entry.seq < head)
          .map((entry) => entry.seq)
          .filter((seq) => this.#snapshots.has(seq));
        return [...new Set(heads)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      },
      syncHold: () => this.#serverDisk.tables.meta.syncHold?.reason ?? null,
      rebuildRunning: () => this.#rebuildRunning(),
      whileDown: (change) => {
        this.#whileDown.push(change);
      },
      addRestartSequence: (source) => {
        if (this.#restartSequences.some((other) => other.id === source.id)) {
          throw new DriverUsageError(`restart sequence ${source.id} was already added`);
        }
        this.#restartSequences.push(source);
      },
    };
  }

  #rebuildRunning(): boolean {
    return (
      this.#serverDisk.tables.meta.syncHold?.reason === "rebuild-running" ||
      this.#evidence.rebuildRunning()
    );
  }

  /** Makes a restore fault's change while the server is down, after its doubles reopened. */
  #changeServerState(change: ServerStateChange): void {
    switch (change.kind) {
      case "restore-older-journal": {
        const copy = this.#restoreServerState(change.toSeq);
        // The store opened at the crash, over the tables the copy replaced. It opens again over the
        // copy, so its first write builds on what was restored, not on what was lost.
        this.#store = this.#store.reopen();
        this.#restorePlainFiles(copy);
        const vault = copy.vaults.get(SCRIPTED_VAULT);
        const state = {
          epoch: copy.meta.currentEpoch,
          vaults:
            vault === undefined
              ? []
              : [{ vault: SCRIPTED_VAULT, head: vault.head, headCheck: vault.headCheck }],
        };
        // With evidence, startup finds the journal behind what was served (SP-157). Without it,
        // the evidence was restored with the journal, and only a history check can notice.
        if (change.evidence) this.#evidence.restoreOlderJournal(state);
        else this.#evidence.acceptJournal(state);
        return;
      }
      case "begin-rebuild-journal":
        beginRebuildJournal(this.#store, this.#evidence);
        this.#afterOperatorWrite();
        return;
      case "finish-rebuild-journal":
        if (this.#serverDisk.tables.meta.syncHold?.reason !== "rebuild-running") {
          // The hold is recorded only in the evidence, so the store takes it before it ends.
          this.#store.beginRebuildJournal();
        }
        finishRebuildJournal(this.#store, this.#evidence);
        this.#afterOperatorWrite();
        return;
      case "secret-loss": {
        const generation = this.#store.replaceSecret();
        this.#secretLosses += 1;
        this.#crypto = new FixedSecretCrypto({
          secret: utf8Encode(`simulated server secret after loss ${this.#secretLosses}`),
          generation,
        });
        this.#secrets.set(generation, this.#crypto);
        this.#dirty = true;
        return;
      }
      default:
        change satisfies never;
    }
  }

  /**
   * A restore puts back the server's whole state, so its plain files come back too: each holds its
   * live file's current content in the copy, and no other file remains. Each is recorded as the
   * server's own write, so no later disk finding can be mistaken for it.
   */
  #restorePlainFiles(copy: ServerStoreDisk["tables"]): void {
    const live = new Map<VaultPath, ContentHash>();
    for (const revision of currentRevisions(copy.revisions.values()).values()) {
      if (revision.state === "live") live.set(revision.path, revision.contentHash);
    }
    for (const path of this.#store.plainPaths(SCRIPTED_VAULT)) {
      if (live.has(path)) continue;
      this.#store.userRemove(SCRIPTED_VAULT, path);
      this.ledger.recordPlainWrite(path);
    }
    for (const [path, hash] of live) {
      const held = this.#store.userRead(SCRIPTED_VAULT, path);
      if (held !== null && sha256ContentHash(held) === hash) continue;
      const bytes = blobBytes(this.#serverDisk, hash);
      if (bytes === null) continue;
      this.#store.userWrite(SCRIPTED_VAULT, path, bytes);
      this.ledger.recordPlainWrite(path);
    }
  }

  /**
   * An operator command wrote the server's tables outside any commit the machine made. The ledger
   * sees the epoch and hold it wrote as it sees a commit's, and the copy at this head is kept.
   */
  #afterOperatorWrite(): void {
    const { tables } = this.#serverDisk;
    const head = serverHead(this.#serverDisk);
    this.#snapshots.record(head, tables);
    this.#observer.serverCommitted(
      { vault: SCRIPTED_VAULT, expect: { head, files: [] }, meta: tables.meta },
      "operator",
    );
    this.#dirty = true;
  }

  /**
   * The restored server's gap commit takes the next sequence a `RestartSequenceSource` chose, in
   * place of the drawn restart gap. Any commit with an entry first, or a chosen sequence the head
   * has passed, ends the choice unused.
   */
  #withRestartSequence(transaction: CommitTransaction): CommitTransaction {
    const chosen = this.#restartSeq;
    if (chosen === null) return transaction;
    const vault = this.#serverDisk.tables.vaults.get(transaction.vault);
    const update = transaction.vaultUpdate;
    if (transaction.entry !== undefined || vault === undefined || chosen <= vault.head) {
      this.#restartSeq = null;
      return transaction;
    }
    if (update === undefined || update.nextSeq <= vault.nextSeq) return transaction;
    this.#restartSeq = null;
    this.driver.trace.record(this.driver.now, "restart-sequence", [["seq", String(chosen)]]);
    return { ...transaction, vaultUpdate: { ...update, nextSeq: chosen } };
  }

  /** The heal phase lets a `rebuild-journal` still running finish while the server is down. */
  #finishRunningRebuild(): void {
    if (!this.#rebuildRunning()) return;
    if (this.driver.isUp(SERVER_NODE)) this.driver.crash(SERVER_NODE, "drop");
    this.#changeServerState({ kind: "finish-rebuild-journal" });
  }

  /** Who still holds this content at the moment of the rollback. */
  #holdersOf(contentHash: ContentHash): RollbackHolder[] {
    return [...this.#rigs.values()].flatMap((rig) => {
      const local = [...rig.vaultDisk.files.keys()].find(
        (path) => localHash(rig.vaultDisk, path) === contentHash,
      );
      const inQueue = [...rig.storeDisk.tables.queue.values()].some(
        (item) => item.contentHash === contentHash || item.deviceVersionHash === contentHash,
      );
      return local === undefined && !inQueue
        ? []
        : [{ device: rig.name, path: local ?? null, inQueue }];
    });
  }

  #armCrash(step: Extract<ScriptedStep, { kind: "arm-crash" }>): void {
    const at: CrashBoundary | undefined = step.at ?? CRASH_BOUNDARIES[step.point];
    const inside = at?.phase === "effect-inside";
    if (inside && !INNER_CRASH_KINDS.includes(at.kind)) {
      throw new DriverUsageError(`no double can crash inside ${at.kind}`);
    }
    // The double crashes only at the chosen occurrence, so the driver must fire on its first crash.
    const stated = inside && step.at !== undefined ? { phase: at.phase, kind: at.kind } : step.at;
    this.driver.armCrash({
      node: step.node,
      point: step.point,
      ...(stated === undefined ? {} : { at: stated }),
      ...(step.outbound === undefined ? {} : { outbound: step.outbound }),
    });
    if (!inside) return;
    const arms = this.#inner.get(step.node) ?? [];
    arms.push({
      kind: at.kind,
      occurrence: at.occurrence ?? 1,
      seen: 0,
      arm: () => this.#armInner(step, at.kind),
    });
    this.#inner.set(step.node, arms);
  }

  #armInner(step: Extract<ScriptedStep, { kind: "arm-crash" }>, kind: string): void {
    const writes = step.insideWrites ?? 0;
    if (step.node === SERVER_NODE) {
      this.#store.crashInsideNextWrite(writes);
      return;
    }
    const rig = this.#rig(step.node);
    if (kind !== "vault-apply") rig.store.crashInsideNextWrite(writes);
    else if (step.tornPrefix !== undefined) rig.vault.tearNextWrite(step.tornPrefix);
    else rig.vault.crashInsideNextIntent(writes);
  }

  /** Delivers the vault events now due to the device. Returns true when any was delivered. */
  #pumpVault(rig: DeviceRig, everything: boolean): boolean {
    const elapsed = Math.max(0, this.driver.now - rig.clockMs);
    rig.vault.advance(elapsed);
    rig.clockMs += elapsed;
    if (everything) rig.vault.settle();
    const events = rig.vault.takeEvents();
    for (const event of events) {
      const input: DeviceInput = { kind: "vault-event", event };
      this.driver.injectDevice(rig.name, input);
    }
    return events.length > 0;
  }

  #pumpVaults(everything: boolean): boolean {
    let delivered = false;
    for (const rig of this.#rigs.values()) {
      if (this.#pumpVault(rig, everything)) delivered = true;
    }
    return delivered;
  }

  /**
   * The user's choice, recorded in the ledger before the device is told (FR-134). A removal is
   * recorded for the content really at the item's path, as the user sees it; the bulk choice names
   * every held item the device reports, as its single request listed them (FR-118).
   */
  #userChoice(device: DeviceId, choice: UserChoice): void {
    if (!this.driver.isUp(device)) {
      throw new DriverUsageError(`${device} must be running for its user to answer a choice`);
    }
    const rig = this.#rig(device);
    const removeAt = (path: VaultPath): void => {
      const bytes = this.localBytes(device, path);
      if (bytes === null) return;
      this.ledger.recordRemoveLocalCopyChoice({
        device,
        path,
        contentHash: sha256ContentHash(bytes),
      });
    };
    if (choice.choice === "remove-local-copy") {
      if (choice.item === "held") removeAt(choice.path);
      if (choice.item === "all-held") {
        for (const item of rig.storeDisk.tables.held.values()) removeAt(item.path);
      }
    }
    if (choice.item === "missing" && choice.choice === "download-again") {
      this.ledger.recordDownloadAgainChoice({ device, file: choice.file });
    }
    this.driver.injectDevice(device, { kind: "user-choice", choice });
  }

  #advance(ms: number, sooner: () => boolean = () => false): void {
    const target = this.driver.now + ms;
    this.driver.scheduleTick(ms);
    this.#drive(() => this.driver.now >= target || sooner());
  }

  /** Whether the device is in the middle of this work (`advance-until-busy`). */
  #isAt(device: DeviceId, work: DeviceWork): boolean {
    if (!this.driver.isUp(device)) return false;
    const state = this.driver.stateOf(device) as {
      readonly job: { readonly kind: string } | null;
      readonly page: unknown;
      readonly awaiting: unknown;
      readonly phase: { readonly kind: string };
    } | null;
    if (state === null) return false;
    switch (work) {
      case "any":
        return state.job !== null || state.page !== null;
      case "page":
        return state.page !== null;
      case "request":
        return state.awaiting !== null;
      case "reconcile":
        return state.phase.kind === "cold-start";
      default:
        return state.job?.kind === work;
    }
  }

  #holds(condition: ScriptedCondition, wireFrom: number): boolean {
    switch (condition.kind) {
      case "wire": {
        let seen = 0;
        for (const record of this.#wire.slice(wireFrom)) {
          const message = record.event === "request-sent" ? record.request : record.response;
          if (record.event !== condition.event || record.device !== condition.device) continue;
          if (message.kind === condition.message) seen++;
        }
        return seen >= (condition.nth ?? 1);
      }
      case "node-down":
        return !this.driver.isUp(condition.node);
      case "node-up":
        return this.driver.isUp(condition.node);
      case "crash-point":
        return this.driver.reachedCrashPoints.includes(condition.point);
      case "journal-head":
        return serverHead(this.#serverDisk) >= (condition.seq as Seq);
      default:
        return condition satisfies never;
    }
  }

  #anyNodeDown(): boolean {
    return [SERVER_NODE, ...this.devices].some((node) => !this.driver.isUp(node));
  }

  /** Why this device has not reached quiescence, or null when it has nothing pending. */
  #deviceBehind(rig: DeviceRig): string | null {
    const head = serverHead(this.#serverDisk);
    const { state, queue, intents } = rig.storeDisk.tables;
    if (state === null) {
      return head > 0n ? `device ${rig.name} stored no state while the head is ${head}` : null;
    }
    if (state.outstanding !== null) return `device ${rig.name} has a request outstanding`;
    // A blocked item waits for the user, not for the run, so it is nothing pending (FR-044).
    const pending = [...queue.values()].filter((item) => item.status !== "blocked").length;
    if (pending > 0) return `device ${rig.name} still has ${pending} queued operation(s)`;
    if (state.coldStart !== null) return `device ${rig.name} is inside a cold-start reconcile`;
    if (intents.size > 0) return `device ${rig.name} has an unfinished local file change`;
    if (head > 0n && state.cursor?.seq !== head) {
      return `device ${rig.name} is at ${String(state.cursor?.seq)} and the head is ${head}`;
    }
    if (head > 0n && this.#otherHistory(rig.name, state.cursor?.check)) {
      return `device ${rig.name} is at the head's sequence ${head} in another history`;
    }
    return null;
  }

  /**
   * A cursor at the head's sequence whose check is not the head's: a rollback whose restarted server
   * re-reached that sequence with other entries. The device has not caught up, and only its next
   * pull, such as the periodic one, finds the restore (FR-057, SP-060). That pull is all the
   * protocol promises: once a pull page has answered the device since the head took this check, a
   * device still in the other history is not behind but wrong, and INV-1 judges it at quiescence.
   */
  #otherHistory(device: DeviceId, check: string | undefined): boolean {
    const headCheck = this.#serverDisk.tables.vaults.get(SCRIPTED_VAULT)?.headCheck;
    if (check === undefined || headCheck === undefined || check === headCheck) return false;
    if (this.#headCheckSeen?.check !== headCheck) {
      this.#headCheckSeen = { check: headCheck, at: this.driver.now };
    }
    return !this.#pageAnsweredAfter(device, this.#headCheckSeen.at);
  }

  /** When the run first saw the head's current check. A page after it answered the new head. */
  #headCheckSeen: { readonly check: string; readonly at: number } | null = null;

  /** Whether a pull page reached this device strictly after this moment. */
  #pageAnsweredAfter(device: DeviceId, since: number): boolean {
    for (let i = this.#wire.length - 1; i >= 0; i -= 1) {
      const record = this.#wire[i];
      if (record === undefined || record.at <= since) return false;
      if (
        record.event === "response-arrived" &&
        record.device === device &&
        record.response.kind === "pull-page"
      ) {
        return true;
      }
    }
    return false;
  }

  /** Every device has nothing outstanding and has caught up with the server's head. */
  #allCaughtUp(): boolean {
    return [...this.#rigs.values()].every((rig) => this.#deviceBehind(rig) === null);
  }

  /** Nothing is on its way and, unless a crashed node is holding things up, nobody is behind. */
  #nothingMoreDue(): boolean {
    if (this.driver.pendingWork > 0) return false;
    return this.#anyNodeDown() || this.#allCaughtUp();
  }

  /** An echo still on its way is work the scheduler cannot see, so it is delivered first. */
  #settled(quiet: boolean): boolean {
    return quiet && !this.#pumpVaults(true);
  }

  #drive(stop: () => boolean): void {
    if (this.#halted) return;
    let budget = this.#maxStepsPerDrive;
    const capped = this.#capAt !== null && this.#capAt - this.#stepCount < budget;
    if (this.#capAt !== null) budget = Math.min(budget, this.#capAt - this.#stepCount);
    for (;;) {
      if (budget <= 0) {
        this.#collectNoQuiescence(this.#capMessage());
        return;
      }
      const base = this.#stepCount;
      let dispatched = 0;
      const outcome = this.driver.runUntil(
        () => {
          this.#stepCount = base + dispatched;
          dispatched += 1;
          this.#pumpVaults(false);
          this.#checkpoint();
          return this.#halted || stop();
        },
        { maxSteps: budget },
      );
      this.#stepCount = base + outcome.steps;
      budget -= outcome.steps;
      this.#checkpoint();
      if (this.#halted || outcome.stopped === "condition") return;
      if (outcome.stopped === "max-steps") {
        this.#collectNoQuiescence(
          capped
            ? this.#capMessage()
            : `the run did not settle within ${this.#maxStepsPerDrive} events`,
        );
        return;
      }
      // Nothing is scheduled, so only an echo still on its way can start anything.
      if (!this.#pumpVaults(true)) {
        this.#atIdle();
        this.#checkpoint();
        return;
      }
    }
  }

  #capMessage(): string {
    const down = [SERVER_NODE, ...this.devices].filter((node) => !this.driver.isUp(node));
    const behind = [...this.#rigs.values()]
      .map((rig) => this.#deviceBehind(rig))
      .filter((why) => why !== null);
    const why = [
      ...(down.length > 0 ? [`down: ${down.join(", ")}`] : []),
      ...this.#ownerDecisions().map((decision) => `waiting for ${decision}`),
      ...this.#stoppedDevices().map((device) => `device ${device} stopped`),
      ...behind,
    ];
    return `the run had not reached quiescence after ${this.#options.quiescenceStepCap} steps of heal and settle (${why.join("; ") || "events still due"})`;
  }

  #collectNoQuiescence(message: string): void {
    this.#collect([{ invariant: "no-quiescence", clause: "settle", message }]);
  }

  #checkpoint(): void {
    if (!this.#dirty) return;
    this.#dirty = false;
    this.#collect(checkRunInvariants(this.truth(), this.ledger, this.#memo));
  }

  #collect(findings: readonly { invariant: ViolationKind; clause: string; message: string }[]) {
    for (const finding of findings) {
      const key = `${finding.invariant}|${finding.clause}|${finding.message}`;
      if (this.#seen.has(key)) continue;
      this.#seen.add(key);
      this.#violations.push({
        invariant: finding.invariant,
        step: this.#stepCount,
        message: `${finding.clause}: ${finding.message}`,
      });
      if (this.#haltOn.has(finding.invariant)) this.#halted = true;
    }
  }

  // True state.

  /** The snapshot the invariant checkers judge. */
  truth(quiescent = false): TrueState {
    return {
      quiescent,
      nowMs: this.driver.now,
      server: readTrueServer(this.#serverDisk, this.#store, this.ledger, this.#memo),
      devices: this.devices.map((name) => {
        const rig = this.#rig(name);
        return readTrueDevice(name, rig.storeDisk, rig.vaultDisk, rig.removals, this.#memo);
      }),
    };
  }

  /** The flushed head, read from the server store's durable layer. */
  head(): Seq {
    return serverHead(this.#serverDisk);
  }

  /** A device's durably saved cursor, read from its store. */
  cursorOf(device: DeviceId): Seq | null {
    return this.#rig(device).storeDisk.tables.state?.cursor?.seq ?? null;
  }

  /**
   * A device's durably saved sync state, read from its store: epoch, lineage, cursor and any open
   * reconcile. Null with no state, as after `device-state-loss`.
   */
  syncStateOf(device: DeviceId): DeviceStoreDisk["tables"]["state"] {
    const state = this.#rig(device).storeDisk.tables.state;
    return state === null ? null : structuredClone(state);
  }

  /** A device's durably saved binding for a file, read from its store, or null with none. */
  bindingOf(device: DeviceId, file: FileId): Binding | null {
    const binding = this.#rig(device).storeDisk.tables.bindings.get(file);
    return binding === undefined ? null : structuredClone(binding);
  }

  /** The bytes really at a path in a device's vault. */
  localBytes(device: DeviceId, path: VaultPath): Uint8Array | null {
    return this.#rig(device).vaultDisk.files.get(path)?.bytes ?? null;
  }

  /** The paths really in a device's vault. */
  localPaths(device: DeviceId): readonly VaultPath[] {
    return [...this.#rig(device).vaultDisk.files.keys()];
  }

  /** The server store's durable tables, as `truth` reads them. For reading only. */
  serverTables(): Readonly<ServerStoreDisk["tables"]> {
    return this.#serverDisk.tables;
  }

  /** The server store. Its durable layer is what `truth` reads, and seeding it is a step. */
  get serverStore(): InMemoryServerStore {
    return this.#seedable({ double: "server-store" }, () => this.#store);
  }

  /**
   * The retention double, wired to the store. Scripting it is a step of the schedule. A run with the
   * random models holds the retention model, whose scripting methods have the same names.
   */
  get retention(): ScriptedRetention {
    return this.#seedable({ double: "retention" }, () => this.#retention as ScriptedRetention);
  }

  /** The auth double. Scripting it is a step of the schedule. */
  get auth(): AcceptAllAuth {
    return this.#seedable({ double: "auth" }, () => this.#auth);
  }

  /** The delete guard's script. Scripting it is a step of the schedule. */
  get guard(): Pick<GuardScript, "holdDeletesOf" | "holdDiskChanges"> {
    return this.#seedable({ double: "guard" }, () => this.#guardScript);
  }

  /** Every delete request the server's delete guard was asked about, in order. */
  guardRequests(): readonly DeleteRequest[] {
    return structuredClone(this.#guardScript.requests);
  }

  /** The path policy every machine of this run was started with. */
  get paths(): MachineConfig["paths"] {
    return this.#config.paths;
  }

  /** Commits a seeded starting state to the server, seen by the ledger like any other commit. */
  seedServerCommit(transaction: CommitTransaction): void {
    this.apply({ kind: "seed-server-commit", transaction });
  }

  /**
   * Applies several seeding steps as one step: each is performed exactly as on its own, and the
   * invariants are checked once, after the last.
   */
  seedBatch(steps: readonly SeedBatchStep[]): void {
    this.apply({ kind: "seed-batch", steps });
  }

  /** Commits a seeded starting state to a device's store, seen by the ledger the same way. */
  seedDeviceCommit(device: DeviceId, transaction: DeviceTransaction): void {
    this.apply({ kind: "seed-device-commit", device, transaction });
  }

  /** A device's store and vault doubles, for a task that seeds a starting state. */
  deviceDoubles(device: DeviceId): {
    readonly store: InMemoryDeviceStore;
    readonly vault: LocalVaultDouble;
  } {
    const rig = this.#rig(device);
    return {
      store: this.#seedable({ double: "device-store", device }, () => rig.store),
      vault: this.#seedable({ double: "device-vault", device }, () => rig.vault),
    };
  }

  /** The token in a device's keychain, which a clone shares with the device it copies. */
  tokenOf(device: DeviceId): string | null {
    return this.#rig(device).identity.token();
  }

  /** Every sequenced request and every response so far, as it really crossed the wire. */
  get wire(): readonly WireRecord[] {
    return this.#wire;
  }

  /** Every capabilities request and answer so far, as it really crossed the wire (FR-094). */
  get capabilitiesWire(): readonly CapabilitiesWireRecord[] {
    return this.#capabilitiesWire;
  }

  /** Every live-update hint the server has sent so far. */
  get hints(): readonly HintRecord[] {
    return this.#hints;
  }

  /** Every call a device made to its merge double so far, in order. */
  get policyCalls(): readonly PolicyCall[] {
    return this.#policyCalls;
  }

  /** Every alert the server raised to the owner so far. */
  ownerAlerts(): readonly OwnerAlert[] {
    return this.#alerts.alerts();
  }

  /**
   * What the owner sees for each device of the vault (FR-105), as the server's `DeviceStateView`
   * builds it from the store. Only while the server is running.
   */
  deviceStates(): readonly DeviceState[] {
    return this.#store.readDeviceStates(SCRIPTED_VAULT).map((facts) => deviceStateOf(facts));
  }

  /** Everything the device has shown its user so far. */
  userMessages(device: DeviceId): readonly SinkRecord[] {
    return this.#rig(device).status.received();
  }

  #unfiredCrashes(): readonly string[] {
    return this.driver
      .unfiredCrashes()
      .map(({ plan }) => `crash ${plan.point} on ${plan.node} was never reached`);
  }

  #unfiredFaults(): readonly string[] {
    return this.driver.network
      .unfiredFaults()
      .map(({ fault, selector }) => `${fault.kind} of ${selector.kind ?? "a message"} never fired`);
  }

  /** Crashes and network faults the script armed that never happened. */
  unfiredScript(): readonly string[] {
    return [...this.#unfiredCrashes(), ...this.#unfiredFaults()];
  }

  // Ending the run (section 3).

  /** The owner decisions sync still needs, read from the server's durable state. */
  #ownerDecisions(): readonly OwnerActionKind[] {
    const { syncHold, devicesSuspendedSince } = this.#serverDisk.tables.meta;
    const decisions: OwnerActionKind[] = [];
    if (syncHold?.reason === "restore-suspected") decisions.push("confirm-restore");
    // Startup holds for a wrong volume the storage check reports without recording the hold, so
    // the check's own report counts as well as a hold on record.
    const reported = this.#evidence.startupCheck();
    if (
      syncHold?.reason === "wrong-volume" ||
      (reported.kind === "hold" && reported.reason === "wrong-volume")
    ) {
      decisions.push("adopt-volume");
    }
    if (devicesSuspendedSince !== null) decisions.push("confirm-device-list");
    return decisions;
  }

  /** Faults off, the network restored, crashed nodes back up, and the owner's decisions made. */
  #heal(round: number): readonly OwnerActionKind[] {
    this.driver.network.restore();
    this.driver.endRandomCrashes();
    this.#finishRunningRebuild();
    // A stopped device waits for its user, who pairs it again, keeping its vault (section 3).
    for (const device of this.#stoppedDevices()) {
      this.driver.crash(device, "drop");
      this.#pairAgain(device);
    }
    for (const node of [SERVER_NODE, ...this.devices]) {
      if (!this.driver.isUp(node)) this.driver.restart(node);
    }
    this.#returnToSuspendedApps();
    const decisions = this.#ownerDecisions();
    decisions.forEach((action, index) => {
      this.ledger.recordOwnerAction({ action, target: null });
      this.driver.injectServer({
        kind: "owner-action",
        correlation: `heal-${round + 1}-${index + 1}`,
        action: { action, vault: SCRIPTED_VAULT, target: null },
      });
    });
    return decisions;
  }

  /**
   * The user returns to an app the operating system left suspended, as the workload's own `resume`
   * action does: `resumed`, then `returned-to-app` (section 3). While suspended a device's periodic
   * pull only waits for the resume, so without this it never pulls again. Heal runs again when a run
   * is replayed, so a replay repeats these inputs as it repeats the owner decisions.
   */
  #returnToSuspendedApps(): void {
    for (const device of this.devices) {
      if (!this.driver.isUp(device)) continue;
      const state = this.driver.stateOf(device) as { work?: { suspended?: boolean } } | null;
      if (state?.work?.suspended !== true) continue;
      this.driver.injectDevice(device, { kind: "app-state", state: "resumed" });
      this.driver.injectDevice(device, { kind: "app-state", state: "returned-to-app" });
    }
  }

  /**
   * Heals and settles until every node is up, no owner decision that sync needs remains and nothing
   * more is due. One decision can lead to the next: adopting a volume can start a new epoch and
   * suspend the devices. True at quiescence as the spec defines it.
   */
  #healAndSettle(): boolean {
    for (let round = 0; round < MAX_HEAL_ROUNDS; round += 1) {
      const issued = this.#heal(round);
      const before = this.#violations.length;
      // A hold that begins while the run settles, such as after a restore, waits for the next round.
      const undecided = (): boolean =>
        this.#ownerDecisions().some((decision) => !issued.includes(decision)) ||
        this.#stoppedDevices().length > 0;
      this.#drive(
        () =>
          undecided() ||
          this.#exhaustionHeld() ||
          (this.#settled(this.driver.pendingWork === 0 && this.#allCaughtUp()) &&
            !this.#plainRetryAwaited()),
      );
      const unsettled = this.#violations
        .slice(before)
        .some((violation) => violation.invariant === "no-quiescence");
      if (this.#halted || unsettled) return false;
      if (this.#exhaustionHeld()) return true;
      // A crash armed for recovery can take a node down again while it settles.
      if (
        this.#anyNodeDown() ||
        this.#ownerDecisions().length > 0 ||
        this.#stoppedDevices().length > 0
      ) {
        continue;
      }
      return this.#reachedQuiescence();
    }
    this.#collectNoQuiescence(
      `a node was down or an owner decision was still needed after ${MAX_HEAL_ROUNDS} heal rounds`,
    );
    return false;
  }

  /** The `plain-file-retry` timer last waited for during heal and settle, and how many were. */
  #plainRetryWaitedFor: number | null = null;
  #plainRetriesWaited = 0;

  /**
   * A plain-file change left pending by a failure the schedule did not script is a deferred outcome
   * (section 3): the server's `plain-file-retry` timer tries it again (machine-interface 4.6), as
   * after a step that found the disk changed and a later commit that preserved that disk content
   * (FR-137, seeds 485 and 588). Settle waits for that timer, at most `PLAIN_RETRIES_AWAITED`
   * times, so a change that can never apply still ends the run and INV-1 judges it. A change whose
   * failure the schedule scripted is left pending, as INV-1 expects it to be.
   */
  #plainRetryAwaited(): boolean {
    if (!this.driver.isUp(SERVER_NODE)) return false;
    const timer = this.driver.armedTimer(SERVER_NODE, "plain-file-retry");
    if (timer === null) return false;
    const scripted = new Set(this.ledger.log.plainFailures.map((failure) => failure.seq));
    const owed = [...this.#serverDisk.tables.pending.values()].some(
      (change) => change.state === "pending" && !scripted.has(change.seq),
    );
    if (!owed) return false;
    if (timer !== this.#plainRetryWaitedFor) {
      if (this.#plainRetriesWaited >= PLAIN_RETRIES_AWAITED) return false;
      this.#plainRetriesWaited += 1;
      this.#plainRetryWaitedFor = timer;
    }
    return true;
  }

  /** The running devices that stopped syncing on a rejection, such as `not-authorized`. */
  #stoppedDevices(): readonly DeviceId[] {
    return this.devices.filter((device) => {
      if (!this.driver.isUp(device)) return false;
      const state = this.driver.stateOf(device) as { phase?: { kind?: string } } | null;
      return state?.phase?.kind === "stopped";
    });
  }

  /** An idle scheduler is not quiescence: nothing may still be pending on any device. */
  #reachedQuiescence(): boolean {
    for (const rig of this.#rigs.values()) {
      const behind = this.#deviceBehind(rig);
      if (behind === null) continue;
      this.#collectNoQuiescence(`the run went idle before quiescence: ${behind}`);
      return false;
    }
    return true;
  }

  /**
   * Whether a `sequence-exhausted` hold ends the run. The hold is written by the machine under test,
   * so it counts only when the ledger itself shows the next sequence would reach 2^63 - 1. Any other
   * such hold is a violation, and the run still goes through heal, settle and every check.
   */
  #holdIsTerminal(): boolean {
    if (this.#serverDisk.tables.meta.syncHold?.reason !== "sequence-exhausted") return false;
    const next = this.ledger.nextSequenceAtLeast();
    if (ledgerShowsExhaustion(next)) return true;
    this.#collect([
      {
        invariant: "no-quiescence",
        clause: "false-sequence-exhausted",
        message: `the server holds for sequence-exhausted, but the ledger shows the next sequence is ${next}`,
      },
    ]);
    return false;
  }

  /**
   * A genuine `sequence-exhausted` hold is in force: the server holds for it and the ledger bears it
   * out. Heal and settle stop there, as the hold never ends by itself (rule N6), and a device under
   * it retries for ever. A hold the ledger does not bear out is judged by `#holdIsTerminal`.
   */
  #exhaustionHeld(): boolean {
    if (this.#serverDisk.tables.meta.syncHold?.reason !== "sequence-exhausted") return false;
    return ledgerShowsExhaustion(this.ledger.nextSequenceAtLeast());
  }

  /**
   * Heal and settle, then every invariant at quiescence. A declared violation ends the run early.
   * When a genuine `sequence-exhausted` hold begins during heal and settle, `underHold` runs before
   * the findings are taken, so a random run can wait until every device is waiting under it.
   */
  finish(underHold?: () => void): RunResult {
    if (this.#result !== null) return this.#result;
    // Read first, because the heal phase forgets every scripted network fault.
    const unfiredFaults = this.#halted ? [] : this.#unfiredFaults();
    const terminalHold = this.#holdIsTerminal();
    const cap = this.#options.quiescenceStepCap;
    if (cap !== undefined) this.#capAt = this.#stepCount + cap;
    const settled = !this.#halted && !terminalHold && this.#healAndSettle();
    if (settled && this.#exhaustionHeld()) underHold?.();
    // A hold can also begin while the run settles.
    const quiescent = settled && !this.#holdIsTerminal();
    this.#atIdle();
    this.#dirty = true;
    this.#checkpoint();
    if (quiescent && !this.#halted) this.#collect(this.#quiescentFindings());
    if (!quiescent && !this.#halted) this.#collect(this.#stoppedFindings());
    if (!this.#halted && this.#twinWanted()) this.#judgeTwin(quiescent);
    // Read last, because a crash armed for recovery can fire during heal and settle.
    const unfiredScript = this.#halted ? [] : [...this.#unfiredCrashes(), ...unfiredFaults];
    const failed = this.#violations.length > 0 || unfiredScript.length > 0;
    this.#result = {
      seed: this.seed,
      profile: "scripted",
      status: failed ? "failed" : "passed",
      violations: [...this.#violations],
      unfiredScript,
      traceDigest: this.driver.trace.digest,
      finalStateDigest: hex(sha256(utf8Encode(canonicalText(this.truth(quiescent))))),
      steps: this.#stepCount,
      coverage: this.#coverage(),
      ...(failed ? { decisionLog: this.schedule() } : {}),
    };
    return this.#result;
  }

  /**
   * INV-9: the same steps again, in a fresh run whose device clocks read differently, must give the
   * same journal, outcomes and final state (section 11).
   */
  #twinWanted(): boolean {
    const { twin, serverMachine, deviceMachine } = this.#options;
    return twin ?? (serverMachine === undefined && deviceMachine === undefined);
  }

  #judgeTwin(quiescent: boolean): void {
    let divergence: string | null;
    try {
      const twin = new ScriptedRun({
        ...this.#options,
        captureTrace: false,
        faults: withTwinClock(this.#options.faults),
        twin: false,
      });
      this.#steps.forEach((step, index) => {
        if (!this.#refused.has(index)) {
          twin.apply(step);
          return;
        }
        // A step the run refused, such as a folder move of no folder, must be refused again.
        let refused = false;
        try {
          twin.apply(step);
        } catch {
          refused = true;
        }
        if (!refused) {
          throw new DriverUsageError(`the twin accepted step ${index + 1}, which the run refused`);
        }
      });
      const result = twin.finish();
      const own = hex(sha256(utf8Encode(canonicalText(this.truth(quiescent)))));
      divergence =
        result.finalStateDigest === own
          ? null
          : (twinDivergence(this.truth(), twin.truth(), canonicalText) ??
            "a twin run that changed only device clocks did not end at quiescence alike");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      divergence = `a twin run that changed only device clocks could not repeat the run: ${message}`;
    }
    if (divergence !== null) {
      this.#collect([{ invariant: "INV-9", clause: "twin", message: divergence }]);
    }
  }

  #quiescentFindings(): readonly InvariantFinding[] {
    return checkRunInvariants(this.truth(true), this.ledger);
  }

  /**
   * A run that stopped short of quiescence, such as a genuine `sequence-exhausted` hold, skips INV-1
   * and is still held to every duty that does not need quiescence: INV-2, INV-3, INV-5, INV-6, INV-7,
   * INV-8 and no sequence after the hold. Nothing is in progress any more, so nothing is excused as
   * still being recorded (R2-C6).
   */
  #stoppedFindings(): readonly InvariantFinding[] {
    return checkRunInvariants({ ...this.truth(false), terminal: true }, this.ledger);
  }

  #coverage(): CoverageCounts {
    const counts: Record<string, number> = {};
    for (const point of this.driver.reachedCrashPoints) {
      const name = `crash-point:${point}`;
      counts[name] = (counts[name] ?? 0) + 1;
    }
    return counts;
  }
}

/** Whether the ledger's least next sequence is one the server may no longer assign (rule N6). */
function ledgerShowsExhaustion(next: bigint): boolean {
  return next >= INT63_MAX;
}

/** How `runScripted` rebuilds what a schedule states as data. */
export interface RunScriptedOptions {
  /** Builds the schedule's fault types. Defaults to every fault type the kernel has. */
  readonly faultCatalogue?: FaultCatalogue;
  readonly captureTrace?: boolean;
}

/** Runs a schedule from start to finish, ending with heal, settle and every invariant. */
export function runScripted(
  schedule: ScriptedSchedule,
  options: RunScriptedOptions = {},
): RunResult {
  const run = new ScriptedRun({
    ...(schedule.seed === undefined ? {} : { seed: schedule.seed }),
    ...(schedule.devices === undefined ? {} : { devices: schedule.devices }),
    ...(schedule.deferDeviceStart === true ? { deferDeviceStart: true } : {}),
    ...(schedule.faults === undefined
      ? {}
      : { faults: faultSetupFromPlan(schedule.faults, options.faultCatalogue) }),
    ...(options.captureTrace === true ? { captureTrace: true } : {}),
  });
  for (const kind of schedule.declared ?? []) run.haltOn(kind);
  for (const step of schedule.steps) run.apply(step);
  return run.finish();
}
