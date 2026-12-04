/**
 * What every pipeline shares: the context a step runs in, the shape of one advance, and the
 * stamping of responses (FR-017, FR-086).
 */
import type {
  Counter,
  CryptoPort,
  DeviceId,
  EpochId,
  HistoryCheck,
  JournalPosition,
  OperationId,
  OperationResult,
  Outcome,
  Rejection,
  RejectionCode,
  Response,
  ResponseBase,
  RevisionRef,
  Seq,
  ServerTimeMs,
  VaultId,
} from "@obsidockd/protocol";
import type { ServerMachineConfig } from "./config.js";
import type { ActionResult, ConnectionId, NotImplemented, PlannedServerEffect } from "./effects.js";
import { type Audience, signEpoch, signPosition } from "./journal/positions.js";
import type { OwnerActionInput, VaultJobWork } from "./machine.js";
import type { OwnerAlert, StoredResult, SyncHoldReason } from "./ports/index.js";
import { responseVersion } from "./versions.js";

/** What a step of any pipeline may read besides its own job. */
export interface StepContext {
  readonly config: ServerMachineConfig;
  readonly nowMs: ServerTimeMs;
  readonly random: (bytes: number) => Uint8Array;
  /** The epoch of the machine's phase, for an answer given before any facts are read. */
  readonly epoch: EpochId;
  /** The phase's hold, or null while serving. */
  readonly held: SyncHoldReason | null;
  /** Devices of the vault that made an accepted request since start, for hints (FR-122). */
  readonly liveDevices: (vault: VaultId) => readonly DeviceId[];
}

/** What a pipeline asks of the machine after one step. */
export interface Advance<Job> {
  /** The job's next state, or null when its last planned effect ends it. */
  readonly job: Job | null;
  /** Effects in order. Only the last one's result returns to the job (rule M3). */
  readonly plan: readonly PlannedServerEffect[];
  /** The machine enters this sync hold (FR-080, rule N6). */
  readonly hold?: SyncHoldReason;
  /**
   * The hold was committed cleared. Once the plan's effects return, startup steps 2 to 5 run
   * from `load-boot` before any request is accepted (FR-131, `sync-hold.ts`).
   */
  readonly leaveHold?: boolean;
  /** A device of a vault was accepted, so it now receives hints. */
  readonly touched?: { readonly vault: VaultId; readonly device: DeviceId };
  /** A plain-file step failed or waited, so the timer must retry it (FR-027). */
  readonly retryPlainFiles?: boolean;
  /** Retention maintenance finished, so the next retention timer may be requested. */
  readonly rearmRetention?: boolean;
  /** An unbuilt path was reached and answered closed. */
  readonly unbuilt?: NotImplemented;
  /** Lane inputs to run after every input already waiting, one at a time (FR-139, section 4.7). */
  readonly enqueue?: readonly (OwnerActionInput | VaultJobWork)[];
}

export function finished<Job>(
  plan: readonly PlannedServerEffect[],
  more: Partial<Advance<Job>> = {},
): Advance<Job> {
  return { ...more, job: null, plan };
}

export function alertEffect(alert: OwnerAlert): PlannedServerEffect {
  return { kind: "alert", alert };
}

/** The typed answer to an owner action or a web or API change. */
export function answerInitiator(correlation: string, result: ActionResult): PlannedServerEffect {
  return { kind: "send", message: { to: "initiator", correlation, result } };
}

export function sendEffect(connection: ConnectionId, response: Response): PlannedServerEffect {
  return { kind: "send", message: { to: "connection", connection, response } };
}

/** Who an answer goes to and how it is stamped. */
export interface Addressee {
  readonly connection: ConnectionId;
  readonly vault: VaultId | null;
  /** Set only when the token identified a device. */
  readonly device: DeviceId | null;
  /** The request's version when supported, else the current one (FR-086). */
  readonly version: number;
  readonly counter: Counter | null;
}

export function answerVersion(requested: number | null, supported: readonly number[]): number {
  return responseVersion(supported, requested);
}

/** Every response carries the current epoch, signed when a device was identified (FR-017). */
export function stamp(
  port: CryptoPort | null,
  to: Addressee,
  epoch: EpochId,
  signed: boolean,
): ResponseBase {
  const audience =
    to.vault !== null && to.device !== null ? { vault: to.vault, device: to.device } : null;
  return {
    version: to.version,
    epoch,
    signedEpoch:
      signed && port !== null && audience !== null ? signEpoch(port, audience, epoch) : null,
    requestCounter: to.counter,
  };
}

export function rejection(
  base: ResponseBase,
  code: RejectionCode,
  reason: string | null = null,
  supportedVersions: readonly number[] | null = null,
): Rejection {
  return {
    ...base,
    kind: "rejection",
    code,
    ...(reason === null ? {} : { reason }),
    ...(supportedVersions === null ? {} : { supportedVersions: [...supportedVersions] }),
  };
}

export function position(
  port: CryptoPort,
  to: Audience,
  epoch: EpochId,
  at: { readonly seq: Seq; readonly check: HistoryCheck },
): JournalPosition {
  return signPosition(port, to, epoch, at.seq, at.check);
}

/**
 * A stored result as the wire carries it: every revision reference qualified with the current
 * epoch, and the position signed for this device (FR-005, FR-022, rule A3).
 */
export function qualify(
  port: CryptoPort,
  to: Audience,
  epoch: EpochId,
  operationId: OperationId,
  outcome: Outcome,
  stored: StoredResult,
): OperationResult {
  const ref = (revision: StoredResult["revision"]): RevisionRef | undefined =>
    revision === undefined ? undefined : { revision, epoch };
  const result: OperationResult = { operationId, outcome };
  if (stored.revision !== undefined) result.revision = ref(stored.revision);
  if (stored.contentHash !== undefined) result.contentHash = stored.contentHash;
  if (stored.deviceVersionRevision !== undefined) {
    result.deviceVersionRevision = ref(stored.deviceVersionRevision);
  }
  if (stored.position !== undefined) result.position = position(port, to, epoch, stored.position);
  if (stored.file !== undefined) result.file = stored.file;
  if (stored.currentPath !== undefined) result.currentPath = stored.currentPath;
  if (stored.copy !== undefined) {
    result.copy = {
      file: stored.copy.file,
      path: stored.copy.path,
      revision: { revision: stored.copy.revision, epoch },
    };
  }
  if (stored.holdId !== undefined) result.holdId = stored.holdId;
  if (stored.skippedMembers !== undefined) result.skippedMembers = [...stored.skippedMembers];
  if (stored.collidingPaths !== undefined) result.collidingPaths = [...stored.collidingPaths];
  if (stored.reason !== undefined) result.reason = stored.reason;
  return result;
}
