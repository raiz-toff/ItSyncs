/** Transfer requests, capabilities and hints (wire-protocol section 7). */
import type {
  ColdStartId,
  ContentHash,
  EpochId,
  FileId,
  RevisionRef,
  SignedEpoch,
  SignedLineage,
  VaultId,
  VaultPath,
} from "../ids.js";
import type { Seq } from "../numbers.js";
import type { ResponseBase } from "./responses.js";

export interface TransferEnvelope {
  version: number;
  vault: VaultId;
  epoch: SignedEpoch | null;
  lineage: SignedLineage | null;
  /** In place of a matching epoch during a reconcile. */
  coldStartId: ColdStartId | null;
}

export interface UploadStatusRequest extends TransferEnvelope {
  kind: "upload-status";
  hash: ContentHash;
  size: number;
  chunkSize: number;
}
export interface UploadChunkRequest extends TransferEnvelope {
  kind: "upload-chunk";
  hash: ContentHash;
  index: number;
  chunkHash: ContentHash;
  /** Base64 in this transport-neutral form. */
  bytes: string;
}
export interface DownloadRequest extends TransferEnvelope {
  kind: "download";
  source: { hash: ContentHash } | { file: FileId; current: true } | { revision: RevisionRef };
  offset: number;
  length: number;
}

export type TransferRequest = UploadStatusRequest | UploadChunkRequest | DownloadRequest;

export interface UploadStatusResponse extends ResponseBase {
  kind: "upload-status";
  state: "open" | "complete" | "expired";
  /** The device sends only the rest (FR-096). */
  receivedChunks: number[];
}
export interface UploadChunkResponse extends ResponseBase {
  kind: "upload-chunk";
  /** False when the chunk's hash did not verify (FR-097). */
  accepted: boolean;
  state: "open" | "complete" | "expired" | "assembled-hash-mismatch";
  receivedChunks: number[];
}
export interface DownloadResponse extends ResponseBase {
  kind: "download";
  hash: ContentHash;
  offset: number;
  totalSize: number;
  bytes: string;
  /** Present when the current revision was requested. */
  current?: { revision: RevisionRef; path: VaultPath; state: "live" | "deleted" };
}
/**
 * The answer when the vault does not hold what a download names: unknown content, an unknown
 * revision or file, or a current revision whose content is gone. It carries no hash and no bytes,
 * so a device can never take it for content, and it counts as a failed attempt (FR-049, FR-053).
 */
export interface DownloadNotHeldResponse extends ResponseBase {
  kind: "download-not-held";
}

export interface CapabilitiesRequest {
  kind: "capabilities";
  version: number;
}

export interface CapabilitiesResponse {
  version: number;
  epoch: EpochId;
  currentVersion: number;
  previousVersion: number | null;
  chunkSize: number;
  /** FR-093, FR-094. */
  singleHost: true;
}

/** FR-102: a hint carries nothing else. It states no version. */
export interface Hint {
  kind: "hint";
  vault: VaultId;
  epoch: EpochId;
  head: Seq;
}
