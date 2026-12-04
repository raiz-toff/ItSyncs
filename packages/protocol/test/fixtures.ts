/** Shared values for the protocol tests. The identifiers come from the vector generator. */
import type {
  AuthTag,
  ColdStartId,
  ContentHash,
  Counter,
  DeviceReport,
  EpochId,
  FileId,
  HistoryCheck,
  HoldId,
  JournalPosition,
  LineageId,
  OperationId,
  RevisionId,
  RevisionRef,
  Seq,
  SignedEpoch,
  SignedLineage,
  VaultPath,
} from "#src/index.js";
import { IDS } from "./canonical-vectors.js";

export const OP1 = IDS.OP1 as OperationId;
export const OP2 = IDS.OP2 as OperationId;
export const FILE1 = IDS.FILE1 as FileId;
export const FILE2 = IDS.FILE2 as FileId;
export const REV1 = IDS.REV1 as RevisionId;
export const REV2 = IDS.REV2 as RevisionId;
export const LIN1 = IDS.LIN1 as LineageId;
export const CS1 = IDS.CS1 as ColdStartId;
export const HOLD1 = IDS.HOLD1 as HoldId;
export const EPOCH1 = IDS.EPOCH1 as EpochId;
export const EPOCH2 = "9b2f6c1e-0d3a-4c5b-8e7f-1a2b3c4d5e6f" as EpochId;
export const TAG1 = IDS.TAG1 as AuthTag;
export const CHECK1 = IDS.CHECK1 as HistoryCheck;
export const HASH1 = IDS.HASH1 as ContentHash;
export const HASH2 = IDS.HASH2 as ContentHash;

export const SEQ_BIG = 9007199254740993n as Seq;
export const COUNTER_BIG = 9223372036854775807n as Counter;

export const signedEpoch: SignedEpoch = { epoch: EPOCH1, tag: TAG1 };
export const signedLineage: SignedLineage = { lineage: LIN1, epoch: EPOCH1, tag: TAG1 };
export const position = (seq: bigint, epoch: EpochId = EPOCH1): JournalPosition => ({
  seq: seq as Seq,
  check: CHECK1,
  epoch,
  tag: TAG1,
});
export const ref = (revision: RevisionId, epoch: EpochId = EPOCH1): RevisionRef => ({
  revision,
  epoch,
});

export const path = (p: string): VaultPath => p as VaultPath;

export const report: DeviceReport = {
  queueLength: 0,
  blockedCount: 1,
  heldCount: 2,
  missingCount: 3,
  lastErrorCode: null,
  protocolVersion: 1,
  softwareVersion: "0.1.0",
};

/** The envelope fields every sequenced request carries. */
export function envelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    vault: "vault-1",
    epoch: signedEpoch,
    nonce: { lineage: signedLineage, counter: 5n as Counter },
    cursor: position(100n),
    seen: position(100n),
    report,
    ...overrides,
  };
}

/** Round-trips a value through the wire: encode, JSON text, parse. */
export function viaJson(encoded: unknown): unknown {
  return JSON.parse(JSON.stringify(encoded));
}
