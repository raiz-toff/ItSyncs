/** Sequenced requests (wire-protocol sections 3 and 4). The token travels outside the body. */
import type {
  ColdStartId,
  ContentHash,
  JournalPosition,
  SignedEpoch,
  SignedLineage,
  VaultId,
} from "../ids.js";
import type { Counter } from "../numbers.js";
import type { Operation, ReconcileOffer } from "./operations.js";

export interface DeviceReport {
  queueLength: number;
  blockedCount: number;
  heldCount: number;
  missingCount: number;
  lastErrorCode: string | null;
  protocolVersion: number;
  softwareVersion: string;
}

export const SEQUENCED_KINDS = [
  "push",
  "pull",
  "report",
  "confirm-held",
  "cold-start-begin",
  "manifest",
  "offer",
] as const;
export type SequencedKind = (typeof SEQUENCED_KINDS)[number];

export interface SequencedEnvelope {
  version: number;
  kind: SequencedKind;
  vault: VaultId;
  /** Null only before a first reconcile. */
  epoch: SignedEpoch | null;
  nonce: { lineage: SignedLineage | null; counter: Counter };
  cursor: JournalPosition | null;
  seen: JournalPosition | null;
  report: DeviceReport;
}

export interface PushRequest extends SequencedEnvelope {
  kind: "push";
  operations: Operation[];
}
export interface PullRequest extends SequencedEnvelope {
  kind: "pull";
  memberOffset: number | null;
  pageSize: number | null;
}
export interface ReportRequest extends SequencedEnvelope {
  kind: "report";
}
/** FR-138. */
export interface ConfirmHeldRequest extends SequencedEnvelope {
  kind: "confirm-held";
  hashes: ContentHash[];
}
export interface ColdStartBeginRequest extends SequencedEnvelope {
  kind: "cold-start-begin";
  coldStartId: ColdStartId;
  priorLineage: SignedLineage | null;
}
export interface ManifestRequest extends SequencedEnvelope {
  kind: "manifest";
  coldStartId: ColdStartId;
  pageToken: string | null;
}
export interface OfferRequest extends SequencedEnvelope {
  kind: "offer";
  coldStartId: ColdStartId;
  offers: ReconcileOffer[];
}

export type SequencedRequest =
  | PushRequest
  | PullRequest
  | ReportRequest
  | ConfirmHeldRequest
  | ColdStartBeginRequest
  | ManifestRequest
  | OfferRequest;

/** The three cold-start kinds. Table R skips checks 4b, 5, 8 and 10 for them. */
export type ColdStartRequest = ColdStartBeginRequest | ManifestRequest | OfferRequest;

export function isColdStartKind(kind: string): boolean {
  return kind === "cold-start-begin" || kind === "manifest" || kind === "offer";
}
