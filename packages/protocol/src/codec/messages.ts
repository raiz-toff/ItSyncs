/** The schema of every message (wire-protocol sections 3 to 5 and 7). */
import { isStandardBase64 } from "../base64url.js";
import { JOURNAL_ENTRY_KINDS, REVISION_CHANGES } from "../entries.js";
import {
  isAuthTag,
  isColdStartId,
  isContentHash,
  isEpochId,
  isFileId,
  isHistoryCheck,
  isHoldId,
  isLineageId,
  isOperationId,
  isRevisionId,
  isVaultId,
  isVaultPath,
  type JournalPosition,
  type RevisionRef,
  type SignedEpoch,
  type SignedLineage,
} from "../ids.js";
import type { Request, Response } from "../messages/all.js";
import type { ContentRef, Operation, ReconcileOffer } from "../messages/operations.js";
import {
  type ColdStartBeginRequest,
  type ConfirmHeldRequest,
  type DeviceReport,
  type InlineContent,
  type ManifestRequest,
  type OfferRequest,
  type PullRequest,
  type PushRequest,
  type ReportRequest,
  SEQUENCED_KINDS,
  type SequencedRequest,
} from "../messages/requests.js";
import {
  type ColdStartBeginResponse,
  type ConfirmHeldResponse,
  type ManifestPage,
  type ManifestSnapshotExpired,
  missingRejectionFields,
  missingResultFields,
  type OfferResponse,
  type OperationResult,
  type PresentedEntry,
  type PullPage,
  type PushResponse,
  type Rejection,
  type ReportResponse,
} from "../messages/responses.js";
import type {
  CapabilitiesRequest,
  CapabilitiesResponse,
  DownloadNotHeldResponse,
  DownloadRequest,
  DownloadResponse,
  Hint,
  TransferRequest,
  UploadChunkRequest,
  UploadChunkResponse,
  UploadStatusRequest,
  UploadStatusResponse,
} from "../messages/transfer.js";
import { OUTCOMES, REJECTION_CODES } from "../outcomes.js";
import { type Decoded, fail } from "./result.js";
import {
  added,
  array,
  boolean,
  byteSize,
  type Codec,
  chunkIndex,
  counter,
  emptyEnvelope,
  guardedString,
  isPlainRecord,
  literal,
  literalTrue,
  nullable,
  object,
  oneOf,
  optional,
  safeCount,
  seq,
  text,
  uniqueArray,
  variants,
} from "./schema.js";

// Identifiers and authenticated values.
const operationId = guardedString("operation ID", isOperationId);
const fileId = guardedString("file ID", isFileId);
const revisionId = guardedString("revision ID", isRevisionId);
const lineageId = guardedString("lineage ID", isLineageId);
const coldStartId = guardedString("cold-start ID", isColdStartId);
const holdId = guardedString("hold ID", isHoldId);
const epochId = guardedString("epoch ID", isEpochId);
const contentHash = guardedString("content hash", isContentHash);
const historyCheck = guardedString("history check", isHistoryCheck);
const authTag = guardedString("authentication tag", isAuthTag);
const vaultPath = guardedString("vault path", isVaultPath);
const vaultId = guardedString("vault ID", isVaultId);
const base64Bytes = guardedString(
  "base64 text",
  (v): v is string => typeof v === "string" && isStandardBase64(v),
);

export const signedEpoch: Codec<SignedEpoch> = object({ epoch: epochId, tag: authTag });
export const signedLineage: Codec<SignedLineage> = object({
  lineage: lineageId,
  epoch: epochId,
  tag: authTag,
});
export const journalPosition: Codec<JournalPosition> = object({
  seq,
  check: historyCheck,
  epoch: epochId,
  tag: authTag,
});
export const revisionRef: Codec<RevisionRef> = object({ revision: revisionId, epoch: epochId });

export const contentRef: Codec<ContentRef> = object({ hash: contentHash, size: byteSize });

// Operations (section 4.1). The base fields come first, in the order the contract lists them.
const operationBase = { operationId, envelope: emptyEnvelope };
const folderMoveMember = object({ file: fileId, base: revisionRef, toPath: vaultPath });

export const operation: Codec<Operation> = variants<Operation>("operation", {
  create: object({
    ...operationBase,
    kind: literal("create"),
    path: vaultPath,
    content: contentRef,
  }),
  edit: object({
    ...operationBase,
    kind: literal("edit"),
    file: fileId,
    base: revisionRef,
    content: contentRef,
  }),
  merge: object({
    ...operationBase,
    kind: literal("merge"),
    file: fileId,
    base: revisionRef,
    deviceVersion: contentRef,
    merged: contentRef,
  }),
  "conflict-copy": object({
    ...operationBase,
    kind: literal("conflict-copy"),
    file: fileId,
    base: revisionRef,
    content: contentRef,
  }),
  move: object({
    ...operationBase,
    kind: literal("move"),
    file: fileId,
    base: revisionRef,
    toPath: vaultPath,
  }),
  "folder-move": object({
    ...operationBase,
    kind: literal("folder-move"),
    members: array(folderMoveMember),
  }),
  delete: object({
    ...operationBase,
    kind: literal("delete"),
    file: fileId,
    base: revisionRef,
    movedOutOfSyncedSet: boolean,
  }),
});

export const reconcileOffer: Codec<ReconcileOffer> = object({
  ...operationBase,
  kind: literal("reconcile-offer"),
  path: vaultPath,
  content: contentRef,
  fromQueuedOperation: boolean,
});

// Sequenced requests (sections 3 and 4).
export const deviceReport: Codec<DeviceReport> = object({
  queueLength: safeCount,
  blockedCount: safeCount,
  heldCount: safeCount,
  missingCount: safeCount,
  lastErrorCode: nullable(text),
  protocolVersion: safeCount,
  softwareVersion: text,
});

/** `kind` is a placeholder here. Each request replaces it and keeps its position. */
const envelopeShape = {
  version: safeCount,
  kind: oneOf("request kind", SEQUENCED_KINDS),
  vault: vaultId,
  epoch: nullable(signedEpoch),
  nonce: object({ lineage: nullable(signedLineage), counter }),
  cursor: nullable(journalPosition),
  seen: nullable(journalPosition),
  report: deviceReport,
};

export const inlineContent: Codec<InlineContent> = object({
  hash: contentHash,
  bytes: base64Bytes,
});

export const pushRequest: Codec<PushRequest> = object({
  ...envelopeShape,
  kind: literal("push"),
  operations: array(operation),
  contents: added(array(inlineContent)),
});
export const pullRequest: Codec<PullRequest> = object({
  ...envelopeShape,
  kind: literal("pull"),
  memberOffset: nullable(safeCount),
  pageSize: nullable(safeCount),
});
export const reportRequest: Codec<ReportRequest> = object({
  ...envelopeShape,
  kind: literal("report"),
});
export const confirmHeldRequest: Codec<ConfirmHeldRequest> = object({
  ...envelopeShape,
  kind: literal("confirm-held"),
  hashes: array(contentHash),
});
export const coldStartBeginRequest: Codec<ColdStartBeginRequest> = object({
  ...envelopeShape,
  kind: literal("cold-start-begin"),
  coldStartId,
  priorLineage: nullable(signedLineage),
});
export const manifestRequest: Codec<ManifestRequest> = object({
  ...envelopeShape,
  kind: literal("manifest"),
  coldStartId,
  pageToken: nullable(text),
});
export const offerRequest: Codec<OfferRequest> = object({
  ...envelopeShape,
  kind: literal("offer"),
  coldStartId,
  offers: array(reconcileOffer),
});

/** The envelope alone, for a request that is rejected before its body matters. */
export const sequencedEnvelope = object(envelopeShape);

export const sequencedRequest: Codec<SequencedRequest> = variants<SequencedRequest>(
  "sequenced request",
  {
    push: pushRequest,
    pull: pullRequest,
    report: reportRequest,
    "confirm-held": confirmHeldRequest,
    "cold-start-begin": coldStartBeginRequest,
    manifest: manifestRequest,
    offer: offerRequest,
  },
);

// Transfer requests (section 7).
const transferShape = {
  version: safeCount,
  vault: vaultId,
  epoch: nullable(signedEpoch),
  lineage: nullable(signedLineage),
  coldStartId: nullable(coldStartId),
};

export const uploadStatusRequest: Codec<UploadStatusRequest> = object({
  ...transferShape,
  kind: literal("upload-status"),
  hash: contentHash,
  size: byteSize,
  chunkSize: byteSize,
});
export const uploadChunkRequest: Codec<UploadChunkRequest> = object({
  ...transferShape,
  kind: literal("upload-chunk"),
  hash: contentHash,
  index: chunkIndex,
  chunkHash: contentHash,
  bytes: base64Bytes,
});

type DownloadSource = DownloadRequest["source"];
const sourceByHash = object({ hash: contentHash });
const sourceByFile = object({ file: fileId, current: literalTrue });
const sourceByRevision = object({ revision: revisionRef });

/** Exactly one of three shapes. A body that mixes shapes is rejected, never half-read. */
const downloadSource: Codec<DownloadSource> = {
  decode: (raw, at) => {
    if (!isPlainRecord(raw)) return fail(`${at}: expected an object`);
    const hasHash = Object.hasOwn(raw, "hash");
    const hasRevision = Object.hasOwn(raw, "revision");
    const hasFile = Object.hasOwn(raw, "file") || Object.hasOwn(raw, "current");
    if ([hasHash, hasRevision, hasFile].filter(Boolean).length !== 1) {
      return fail(`${at}: a download source names exactly one of hash, file or revision`);
    }
    if (hasHash) return sourceByHash.decode(raw, at);
    if (hasRevision) return sourceByRevision.decode(raw, at);
    return sourceByFile.decode(raw, at);
  },
  encode: (value) => {
    if ("hash" in value) return sourceByHash.encode(value);
    if ("revision" in value) return sourceByRevision.encode(value);
    return sourceByFile.encode(value);
  },
  canon: () => {
    throw new RangeError(
      "a download source has no canonical encoding, because no digest covers it",
    );
  },
};

export const downloadRequest: Codec<DownloadRequest> = object({
  ...transferShape,
  kind: literal("download"),
  source: downloadSource,
  offset: byteSize,
  length: byteSize,
  more: added(array(contentHash)),
});

export const transferRequest: Codec<TransferRequest> = variants<TransferRequest>(
  "transfer request",
  {
    "upload-status": uploadStatusRequest,
    "upload-chunk": uploadChunkRequest,
    download: downloadRequest,
  },
);

export const capabilitiesRequest: Codec<CapabilitiesRequest> = object({
  kind: literal("capabilities"),
  version: safeCount,
});

export const anyRequest: Codec<Request> = variants<Request>("request", {
  push: pushRequest,
  pull: pullRequest,
  report: reportRequest,
  "confirm-held": confirmHeldRequest,
  "cold-start-begin": coldStartBeginRequest,
  manifest: manifestRequest,
  offer: offerRequest,
  "upload-status": uploadStatusRequest,
  "upload-chunk": uploadChunkRequest,
  download: downloadRequest,
  capabilities: capabilitiesRequest,
});

// Responses (section 5).

/** Adds a check that runs after decoding and before encoding. */
function refine<T>(inner: Codec<T>, problem: (value: T) => string | null): Codec<T> {
  return {
    decode: (raw, at): Decoded<T> => {
      const r = inner.decode(raw, at);
      if (!r.ok) return r;
      const p = problem(r.value);
      return p === null ? r : fail(`${at}: ${p}`);
    },
    encode: (value) => {
      const p = problem(value);
      if (p !== null) throw new RangeError(p);
      return inner.encode(value);
    },
    canon: (value, out) => inner.canon(value, out),
  };
}

export const operationResult: Codec<OperationResult> = refine(
  object({
    operationId,
    outcome: oneOf("outcome", OUTCOMES),
    revision: optional(revisionRef),
    contentHash: optional(contentHash),
    deviceVersionRevision: optional(revisionRef),
    position: optional(journalPosition),
    file: optional(fileId),
    currentPath: optional(vaultPath),
    copy: optional(object({ file: fileId, path: vaultPath, revision: revisionRef })),
    holdId: optional(holdId),
    skippedMembers: optional(array(fileId)),
    collidingPaths: optional(array(vaultPath)),
    missingContent: optional(array(contentHash)),
    reason: optional(text),
  }),
  (result) => {
    const missing = missingResultFields(result);
    return missing.length === 0
      ? null
      : `a ${result.outcome} result must carry ${missing.join(", ")}`;
  },
);

const responseBase = {
  version: safeCount,
  epoch: epochId,
  signedEpoch: nullable(signedEpoch),
  requestCounter: nullable(counter),
};

export const presentedEntry: Codec<PresentedEntry> = object({
  kind: oneOf("journal entry kind", JOURNAL_ENTRY_KINDS),
  seq,
  file: nullable(fileId),
  revisions: array(
    object({
      file: fileId,
      revision: revisionRef,
      hash: contentHash,
      size: byteSize,
      path: vaultPath,
      state: oneOf("revision state", ["live", "deleted"] as const),
      changes: uniqueArray(oneOf("revision change", REVISION_CHANGES)),
      role: oneOf("revision role", ["current", "device-version", "merged"] as const),
    }),
  ),
  members: array(
    object({ file: fileId, revision: revisionRef, fromPath: vaultPath, toPath: vaultPath }),
  ),
  holdId: nullable(holdId),
  autoMerged: boolean,
  envelope: emptyEnvelope,
});

const pushResponse: Codec<PushResponse> = object({
  ...responseBase,
  kind: literal("push-result"),
  results: array(operationResult),
  seen: journalPosition,
});
const offerResponse: Codec<OfferResponse> = object({
  ...responseBase,
  kind: literal("offer-result"),
  results: array(operationResult),
  seen: journalPosition,
});
const reportResponse: Codec<ReportResponse> = object({
  ...responseBase,
  kind: literal("report-accepted"),
  seen: journalPosition,
});
const confirmHeldResponse: Codec<ConfirmHeldResponse> = object({
  ...responseBase,
  kind: literal("held-confirmation"),
  results: array(
    object({ hash: contentHash, state: oneOf("held state", ["held", "not-held"] as const) }),
  ),
  seen: journalPosition,
});
const pullPage: Codec<PullPage> = object({
  ...responseBase,
  kind: literal("pull-page"),
  start: journalPosition,
  end: journalPosition,
  entries: array(presentedEntry),
  more: boolean,
  remainingBeforePage: safeCount,
  head: journalPosition,
  floor: seq,
  continuation: nullable(object({ seq, memberOffset: safeCount })),
});
const manifestPage: Codec<ManifestPage> = object({
  ...responseBase,
  kind: literal("manifest-page"),
  snapshot: journalPosition,
  totalFiles: safeCount,
  files: array(
    object({
      file: fileId,
      path: vaultPath,
      revision: revisionRef,
      hash: contentHash,
      size: byteSize,
      lastSeq: seq,
    }),
  ),
  nextPageToken: nullable(text),
});
const snapshotExpired: Codec<ManifestSnapshotExpired> = object({
  ...responseBase,
  kind: literal("snapshot-expired"),
});
const coldStartBegun: Codec<ColdStartBeginResponse> = object({
  ...responseBase,
  kind: literal("cold-start-begun"),
  lineage: signedLineage,
});
const rejection: Codec<Rejection> = refine(
  object({
    ...responseBase,
    kind: literal("rejection"),
    code: oneOf("rejection code", REJECTION_CODES),
    reason: optional(text),
    supportedVersions: optional(array(safeCount)),
  }),
  (r) => {
    const missing = missingRejectionFields(r);
    return missing.length === 0 ? null : `a ${r.code} rejection must carry ${missing.join(", ")}`;
  },
);
const uploadStatusResponse: Codec<UploadStatusResponse> = object({
  ...responseBase,
  kind: literal("upload-status"),
  state: oneOf("upload state", ["open", "complete", "expired"] as const),
  receivedChunks: array(chunkIndex),
});
const uploadChunkResponse: Codec<UploadChunkResponse> = object({
  ...responseBase,
  kind: literal("upload-chunk"),
  accepted: boolean,
  state: oneOf("upload state", ["open", "complete", "expired", "assembled-hash-mismatch"] as const),
  receivedChunks: array(chunkIndex),
});
const downloadResponse: Codec<DownloadResponse> = object({
  ...responseBase,
  kind: literal("download"),
  hash: contentHash,
  offset: byteSize,
  totalSize: byteSize,
  bytes: base64Bytes,
  current: optional(
    object({
      revision: revisionRef,
      path: vaultPath,
      state: oneOf("revision state", ["live", "deleted"] as const),
    }),
  ),
  more: added(array(object({ hash: contentHash, bytes: base64Bytes }))),
});

const downloadNotHeldResponse: Codec<DownloadNotHeldResponse> = object({
  ...responseBase,
  kind: literal("download-not-held"),
});

export const response: Codec<Response> = variants<Response>("response", {
  "push-result": pushResponse,
  "offer-result": offerResponse,
  "report-accepted": reportResponse,
  "held-confirmation": confirmHeldResponse,
  "pull-page": pullPage,
  "manifest-page": manifestPage,
  "snapshot-expired": snapshotExpired,
  "cold-start-begun": coldStartBegun,
  rejection,
  "upload-status": uploadStatusResponse,
  "upload-chunk": uploadChunkResponse,
  download: downloadResponse,
  "download-not-held": downloadNotHeldResponse,
});

export const capabilitiesResponse: Codec<CapabilitiesResponse> = object({
  version: safeCount,
  epoch: epochId,
  currentVersion: safeCount,
  previousVersion: nullable(safeCount),
  chunkSize: byteSize,
  singleHost: literalTrue,
  inlineContent: added(object({ maxContentBytes: byteSize, maxRequestBytes: byteSize })),
  downloadMany: added(object({ maxContents: safeCount, maxBytes: byteSize })),
});

export const hint: Codec<Hint> = object({
  kind: literal("hint"),
  vault: vaultId,
  epoch: epochId,
  head: seq,
});
