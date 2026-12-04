/** Device-facing server entities (data-model sections 2.9 to 2.13). */
import type {
  ByteSize,
  ChunkIndex,
  ColdStartId,
  ContentHash,
  Counter,
  DeviceId,
  DeviceReport,
  EpochId,
  FileId,
  HoldId,
  LineageId,
  OperationId,
  RejectionCode,
  RevisionId,
  Seq,
  ServerTimeMs,
  VaultId,
} from "@obsidockd/protocol";

export type DeviceFlag = "behind" | "beyond-retention";

/** One device of one vault (2.9). One token is scoped to one vault. */
export interface DeviceRecord {
  readonly deviceId: DeviceId;
  readonly vaultId: VaultId;
  readonly currentLineage: LineageId | null;
  /** Cleared by cold-start begin (FR-062). */
  readonly lastCounter: Counter | null;
  /** 32 bytes. Detects `request-duplicate` (FR-059). */
  readonly lastRequestDigest: Uint8Array | null;
  /** Only what the device declared (FR-061). Cleared by cold-start begin. */
  readonly lastDeclaredCursor: Seq | null;
  /** Set by cold-start begin, cleared by the first accepted pull. A push while true fails check 12 (FR-120). */
  readonly reconcileOpen: boolean;
  /** Written when the declared cursor advances (FR-106). Null until it first does. */
  readonly cursorAdvancedAt: ServerTimeMs | null;
  /** Written when an acknowledging outcome is recorded for this device (FR-106). Null until then. */
  readonly lastAckAt: ServerTimeMs | null;
  /** The last accepted report (FR-104). Null before the first. */
  readonly report: DeviceReport | null;
  readonly lastContactAt: ServerTimeMs | null;
  /** May be written on a rejected request with a valid token (FR-015). */
  readonly lastRejection: RejectionCode | null;
  readonly flags: readonly DeviceFlag[];
}

export type LineageStatus = "current" | "superseded";

/** Every issued lineage is kept (FR-116). Flushed before the response (FR-062). */
export interface LineageRecord {
  readonly lineage: LineageId;
  readonly deviceId: DeviceId;
  readonly epoch: EpochId;
  readonly status: LineageStatus;
}

/** A repeated begin returns the same lineage (FR-062, SP-125). */
export interface ColdStartRecord {
  readonly deviceId: DeviceId;
  readonly coldStartId: ColdStartId;
  readonly lineage: LineageId;
  readonly epoch: EpochId;
}

/** One session belongs to exactly this vault, device, content hash and epoch (FR-098). */
export interface UploadSession {
  readonly vaultId: VaultId;
  readonly deviceId: DeviceId;
  readonly contentHash: ContentHash;
  readonly epoch: EpochId;
  readonly chunkSize: ByteSize;
  readonly totalSize: ByteSize;
  /** Only chunks whose hash verified (FR-097). */
  readonly received: readonly ChunkIndex[];
  /** Valid for at least 7 days since the last chunk (FR-099). */
  readonly lastActivityAt: ServerTimeMs;
}

export type DeleteHoldState = "pending" | "accepted" | "accepted-stale" | "restored";

/** A delete waiting for the owner. `pending` never times out (Principle IV, SP-251). */
export interface DeleteHold {
  readonly holdId: HoldId;
  readonly vaultId: VaultId;
  readonly fileId: FileId;
  readonly base: RevisionId;
  readonly operationId: OperationId;
  readonly deviceId: DeviceId;
  readonly state: DeleteHoldState;
}

export type SyncHoldReason =
  | "restore-suspected"
  | "wrong-volume"
  | "journal-unusable"
  | "rebuild-running"
  | "sequence-exhausted";

/** Part of `ServerMeta`. Named in `sync-unavailable`, and it survives restart (FR-080). */
export interface SyncHold {
  readonly reason: SyncHoldReason;
  readonly startedAt: ServerTimeMs;
  /** Epochs carried by or bound to the rejected request, recorded as earlier when the owner confirms (FR-116). */
  readonly evidenceEpochs: readonly EpochId[];
}
