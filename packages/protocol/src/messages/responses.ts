/** Responses (wire-protocol section 5) and the fields each outcome must carry. */
import type { JournalEntryKind } from "../entries.js";
import type {
  ContentHash,
  EpochId,
  FileId,
  HoldId,
  JournalPosition,
  OperationId,
  RevisionRef,
  SignedEpoch,
  SignedLineage,
  VaultPath,
} from "../ids.js";
import type { Counter, Seq } from "../numbers.js";
import type { Outcome, RejectionCode } from "../outcomes.js";
import type { OperationKind } from "./operations.js";

export interface ResponseBase {
  version: number;
  /** Always present, on every response (FR-017). */
  epoch: EpochId;
  /** Null when the token identified no device, or while held with an unusable secret. */
  signedEpoch: SignedEpoch | null;
  /** Lets the device match the response (FR-014). */
  requestCounter: Counter | null;
}

export interface OperationResult {
  operationId: OperationId;
  outcome: Outcome;
  revision?: RevisionRef;
  contentHash?: ContentHash;
  /** For `merged`. */
  deviceVersionRevision?: RevisionRef;
  position?: JournalPosition;
  file?: FileId;
  currentPath?: VaultPath;
  copy?: { file: FileId; path: VaultPath; revision: RevisionRef };
  holdId?: HoldId;
  skippedMembers?: FileId[];
  collidingPaths?: VaultPath[];
  missingContent?: ContentHash[];
  reason?: string;
}

export interface PushResponse extends ResponseBase {
  kind: "push-result";
  results: OperationResult[];
  /** The head when the response was built. */
  seen: JournalPosition;
}

export interface OfferResponse extends ResponseBase {
  kind: "offer-result";
  /** One per offer, in the listed order. */
  results: OperationResult[];
  seen: JournalPosition;
}

export interface ReportResponse extends ResponseBase {
  kind: "report-accepted";
  seen: JournalPosition;
}

export interface ConfirmHeldResponse extends ResponseBase {
  kind: "held-confirmation";
  /** `held` means the content is pinned (FR-138). */
  results: { hash: ContentHash; state: "held" | "not-held" }[];
  seen: JournalPosition;
}

export interface PresentedEntry {
  kind: JournalEntryKind;
  seq: Seq;
  /** Set on `conflict-note` and `hold-resolved` entries. */
  file: FileId | null;
  revisions: {
    file: FileId;
    revision: RevisionRef;
    hash: ContentHash;
    size: number;
    path: VaultPath;
    state: "live" | "deleted";
    changes: ("content" | "path")[];
    role: "current" | "device-version" | "merged";
  }[];
  members: { file: FileId; revision: RevisionRef; fromPath: VaultPath; toPath: VaultPath }[];
  holdId: HoldId | null;
  autoMerged: boolean;
  envelope: null;
}

export interface PullPage extends ResponseBase {
  kind: "pull-page";
  start: JournalPosition;
  end: JournalPosition;
  entries: PresentedEntry[];
  more: boolean;
  /** A count of entries, never a subtraction. */
  remainingBeforePage: number;
  head: JournalPosition;
  floor: Seq;
  continuation: { seq: Seq; memberOffset: number } | null;
}

export interface ManifestPage extends ResponseBase {
  kind: "manifest-page";
  snapshot: JournalPosition;
  totalFiles: number;
  files: {
    file: FileId;
    path: VaultPath;
    revision: RevisionRef;
    hash: ContentHash;
    size: number;
    lastSeq: Seq;
  }[];
  nextPageToken: string | null;
}

/** The device begins again (FR-121). */
export interface ManifestSnapshotExpired extends ResponseBase {
  kind: "snapshot-expired";
}

export interface ColdStartBeginResponse extends ResponseBase {
  kind: "cold-start-begun";
  lineage: SignedLineage;
}

export interface Rejection extends ResponseBase {
  kind: "rejection";
  code: RejectionCode;
  reason?: string;
  supportedVersions?: number[];
}

/** Every field an `OperationResult` can carry. */
export type ResultField = Exclude<keyof OperationResult, "operationId" | "outcome">;

/**
 * Fields an outcome must carry (the table of wire-protocol section 5). The decoder enforces
 * `always` and `anyOf`. The rest depend on the operation the result answers, or on the server's
 * state, so `missingResultFields` applies them when the caller supplies that context.
 */
export interface ResultFieldRule {
  /** Every one of these must be present. */
  readonly always: readonly ResultField[];
  /** At least one of these groups must be fully present. */
  readonly anyOf?: readonly (readonly ResultField[])[];
  /** Also required when the operation carries content (create, edit, merge, conflict-copy, offer). */
  readonly forContentOperations?: readonly ResultField[];
  /** Also required when the operation is a folder move. */
  readonly forFolderMove?: readonly ResultField[];
  /** Also required unless the file is deleted. */
  readonly unlessFileDeleted?: readonly ResultField[];
}

export const RESULT_FIELD_RULES: Readonly<Record<Outcome, ResultFieldRule>> = {
  committed: {
    always: ["revision", "position", "file", "currentPath"],
    forContentOperations: ["contentHash"],
    forFolderMove: ["skippedMembers"],
  },
  "already-present": {
    always: ["contentHash", "currentPath"],
    anyOf: [["revision", "file"], ["copy"]],
  },
  merged: {
    always: ["revision", "deviceVersionRevision", "contentHash", "position", "file", "currentPath"],
  },
  "conflict-copy": { always: ["copy", "contentHash", "position", "file"] },
  revived: { always: ["revision", "contentHash", "position", "file", "currentPath"] },
  "matched-history": { always: ["revision", "contentHash", "file", "currentPath"] },
  "held-local": { always: ["reason"] },
  "delete-held": { always: ["holdId", "file"] },
  "delete-stale": { always: ["revision", "position", "file", "currentPath"] },
  "move-stale": { always: ["file"], unlessFileDeleted: ["currentPath"] },
  stale: { always: ["revision", "file"] },
  "merge-rejected": { always: ["reason"] },
  "path-collision": { always: ["collidingPaths"] },
  "path-rejected": { always: ["reason"] },
  "not-representable": { always: ["reason"] },
  "base-unknown": { always: [] },
  "operation-id-reused": { always: [] },
  "content-missing": { always: ["missingContent"] },
  "retry-later": { always: ["reason"] },
};

export interface ResultContext {
  /** The kind of operation the result answers, when the caller knows it. */
  readonly operationKind?: OperationKind | "reconcile-offer";
  /** True when the file the result names is deleted, when the caller knows it. */
  readonly fileDeleted?: boolean;
}

const CONTENT_OPERATIONS: readonly string[] = [
  "create",
  "edit",
  "merge",
  "conflict-copy",
  "reconcile-offer",
];

/** The fields of a result that its outcome requires and it lacks. An empty list means complete. */
export function missingResultFields(
  result: OperationResult,
  context: ResultContext = {},
): ResultField[] {
  const rule = RESULT_FIELD_RULES[result.outcome];
  const missing: ResultField[] = [];
  const need = (fields: readonly ResultField[] | undefined): void => {
    for (const field of fields ?? []) {
      if (result[field] === undefined && !missing.includes(field)) missing.push(field);
    }
  };
  need(rule.always);
  if (rule.anyOf !== undefined) {
    const satisfied = rule.anyOf.some((group) => group.every((f) => result[f] !== undefined));
    if (!satisfied) need(rule.anyOf[0]);
  }
  const kind = context.operationKind;
  if (kind !== undefined && CONTENT_OPERATIONS.includes(kind)) need(rule.forContentOperations);
  if (kind === "folder-move") need(rule.forFolderMove);
  if (context.fileDeleted === false) need(rule.unlessFileDeleted);
  return missing;
}

/** Fields a rejection must carry, beyond `code`. */
export function missingRejectionFields(rejection: {
  code: RejectionCode;
  reason?: string | undefined;
  supportedVersions?: number[] | undefined;
}): string[] {
  const missing: string[] = [];
  if (rejection.code === "version-unsupported") {
    if (rejection.supportedVersions === undefined || rejection.supportedVersions.length === 0) {
      missing.push("supportedVersions");
    }
  }
  if (rejection.code === "identity-conflict") {
    if (rejection.reason !== "unverified-value" && rejection.reason !== "superseded-lineage") {
      missing.push("reason");
    }
  }
  if (rejection.code === "sync-unavailable" && rejection.reason === undefined) {
    missing.push("reason");
  }
  return missing;
}
