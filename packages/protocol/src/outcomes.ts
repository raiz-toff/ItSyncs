/**
 * Tables O and R as data (FR-015, FR-016). The spec is the source of each row, and the table-shape
 * tests compare these arrays with the spec's tables.
 */

export const OUTCOMES = [
  "committed",
  "already-present",
  "merged",
  "conflict-copy",
  "revived",
  "matched-history",
  "held-local",
  "delete-held",
  "delete-stale",
  "move-stale",
  "stale",
  "merge-rejected",
  "path-collision",
  "path-rejected",
  "not-representable",
  "base-unknown",
  "operation-id-reused",
  "content-missing",
  "retry-later",
] as const;
export type Outcome = (typeof OUTCOMES)[number];

/**
 * The `reason` a `path-rejected` outcome carries when the path interface reports a target outside
 * the vault's synced set (Table C row 1a, Table B row 2). A folder move refused for this reason is
 * resent by the device as explicit deletes (FR-033, FR-044).
 */
export const OUTSIDE_SYNCED_SET_REASON = "outside-synced-set";

export const REJECTION_CODES = [
  "version-unsupported",
  "not-authorized",
  "device-suspended",
  "sync-unavailable",
  "identity-conflict",
  "cursor-outside-history",
  "epoch-mismatch",
  "nonce-regressed",
  "request-duplicate",
  "cursor-expired",
  "cursor-regressed",
  "envelope-unsupported",
  "cold-start-violation",
] as const;
export type RejectionCode = (typeof REJECTION_CODES)[number];

/** Table O's class column. */
export type OutcomeClass = "acknowledging" | "final" | "not-acknowledged" | "deferred";

export interface OutcomeRow {
  readonly outcome: Outcome;
  readonly class: OutcomeClass;
  readonly meaning: string;
  readonly deviceAction: string;
}

/** Table O, in the spec's row order. */
export const TABLE_O: readonly OutcomeRow[] = [
  {
    outcome: "committed",
    class: "acknowledging",
    meaning: "The change is durable as a new revision",
    deviceAction: "Clear the operation",
  },
  {
    outcome: "already-present",
    class: "acknowledging",
    meaning: "The server already holds this exact result, so nothing was added",
    deviceAction: "Clear the operation and adopt the named revision",
  },
  {
    outcome: "merged",
    class: "acknowledging",
    meaning: "The device's version and the merged content are durable",
    deviceAction: "Clear the operation and apply the merged content if the local file is unchanged",
  },
  {
    outcome: "conflict-copy",
    class: "acknowledging",
    meaning: "The pushed content is durable as a conflict copy",
    deviceAction: "Clear the operation and take the server's current content at the original path",
  },
  {
    outcome: "revived",
    class: "acknowledging",
    meaning: "The pushed content is durable and the deleted file is live again",
    deviceAction: "Clear the operation",
  },
  {
    outcome: "matched-history",
    class: "acknowledging",
    meaning: "The offered content is a retained revision",
    deviceAction: "Clear the offer and take the server's current content",
  },
  {
    outcome: "held-local",
    class: "final",
    meaning: "The server deleted or moved this content earlier",
    deviceAction: "Keep the file as a held item and report it",
  },
  {
    outcome: "delete-held",
    class: "final",
    meaning: "The delete waits for the owner",
    deviceAction: "Clear the operation and record a missing item with the hold ID",
  },
  {
    outcome: "delete-stale",
    class: "final",
    meaning: "The file changed, so the delete did not apply",
    deviceAction: "Clear the operation and download the file",
  },
  {
    outcome: "move-stale",
    class: "final",
    meaning: "The file's path changed first, or the file is deleted",
    deviceAction: "Clear the operation, follow the server's state and tell the user",
  },
  {
    outcome: "stale",
    class: "not-acknowledged",
    meaning: "The server's content changed after the base",
    deviceAction: "Keep the edit and follow FR-035",
  },
  {
    outcome: "merge-rejected",
    class: "not-acknowledged",
    meaning: "The server's validator refused the merged content",
    deviceAction: "Keep the edit and push a conflict copy",
  },
  {
    outcome: "path-collision",
    class: "not-acknowledged",
    meaning: "The path collides with another live file",
    deviceAction: "Keep the local file as a blocked item and say what to do",
  },
  {
    outcome: "path-rejected",
    class: "not-acknowledged",
    meaning: "The path interface refused the path",
    deviceAction: "Keep the local file as a blocked item and say what to do",
  },
  {
    outcome: "not-representable",
    class: "not-acknowledged",
    meaning: "The previous protocol version could not represent the resulting entry",
    deviceAction: "Keep the local file as a blocked item and say what to do",
  },
  {
    outcome: "base-unknown",
    class: "not-acknowledged",
    meaning: "The file or base is not in this history",
    deviceAction: "Keep the content and run a cold-start reconcile",
  },
  {
    outcome: "operation-id-reused",
    class: "not-acknowledged",
    meaning: "The operation ID was used for a different operation",
    deviceAction: "Keep the content, report the error and run a cold-start reconcile",
  },
  {
    outcome: "content-missing",
    class: "deferred",
    meaning: "The server needs the content first",
    deviceAction: "Upload it and retry the same operation ID",
  },
  {
    outcome: "retry-later",
    class: "deferred",
    meaning: "The server cannot decide now",
    deviceAction: "Retry the same operation ID later and show the reason",
  },
];

const CLASS_BY_OUTCOME: ReadonlyMap<Outcome, OutcomeClass> = new Map(
  TABLE_O.map((row) => [row.outcome, row.class]),
);

export function outcomeClass(outcome: Outcome): OutcomeClass {
  return CLASS_BY_OUTCOME.get(outcome) as OutcomeClass;
}

/** True for the Acknowledging class (FR-040, test 3). */
export function isAcknowledging(outcome: Outcome): boolean {
  return outcomeClass(outcome) === "acknowledging";
}

/**
 * How a device reacts to a rejection of its outstanding request (Table R, and machine-interface
 * section 5.4). A rejection never discards local files or the queue, except as FR-068 directs
 * during a cold-start reconcile.
 */
export type DeviceReaction =
  /** Stop syncing and tell the user to update. */
  | "stop-update"
  /** Stop syncing and tell the user to pair again. */
  | "stop-pair-again"
  /** Stop syncing and report the error. */
  | "stop-report"
  /** Wait and retry, with no cold-start reconcile yet. */
  | "wait-retry"
  /** Run a cold-start reconcile. */
  | "cold-start"
  /** Run a cold-start reconcile once the sync hold ends. */
  | "cold-start-after-hold"
  /** Treat local sync state as lost and run a cold-start reconcile that names no lineage. */
  | "cold-start-no-lineage"
  /** Ignore the response and continue under FR-043. */
  | "ignore-continue";

export type IdentityConflictReason = "unverified-value" | "superseded-lineage";

/** A check number. Number 9 is unused, so the other numbers stay stable. */
export type CheckId =
  | "1"
  | "2"
  | "3"
  | "4"
  | "4a"
  | "4b"
  | "5"
  | "6"
  | "7"
  | "8"
  | "10"
  | "11"
  | "12";

export interface RejectionRow {
  readonly check: CheckId;
  readonly test: string;
  readonly code: RejectionCode;
  /** The `reason` the rejection carries, when the table names one. */
  readonly reason: IdentityConflictReason | null;
  /** The owner is alerted when this check fails. */
  readonly ownerAlert: boolean;
  /** A sync hold begins when this check fails. */
  readonly syncHold: boolean;
  readonly reaction: DeviceReaction;
}

/** The checks in evaluation order. Check 7 has two rows, one for each code it can return. */
export const CHECK_ORDER: readonly CheckId[] = [
  "1",
  "2",
  "3",
  "4",
  "4a",
  "4b",
  "5",
  "6",
  "7",
  "8",
  "10",
  "11",
  "12",
];

/** Table R, in evaluation order. */
export const TABLE_R: readonly RejectionRow[] = [
  {
    check: "1",
    test: "Protocol version is supported",
    code: "version-unsupported",
    reason: null,
    ownerAlert: false,
    syncHold: false,
    reaction: "stop-update",
  },
  {
    check: "2",
    test: "Token is valid and authorised for this vault",
    code: "not-authorized",
    reason: null,
    ownerAlert: false,
    syncHold: false,
    reaction: "stop-pair-again",
  },
  {
    check: "3",
    test: "Token is not suspended after a restore",
    code: "device-suspended",
    reason: null,
    ownerAlert: false,
    syncHold: false,
    reaction: "wait-retry",
  },
  {
    check: "4",
    test: "No sync hold is active, and the vault has no unfinished startup plain-file change",
    code: "sync-unavailable",
    reason: null,
    ownerAlert: false,
    syncHold: false,
    reaction: "wait-retry",
  },
  {
    check: "4a",
    test: "Every epoch, lineage and journal position in the request is authentic",
    code: "identity-conflict",
    reason: "unverified-value",
    ownerAlert: true,
    syncHold: false,
    reaction: "cold-start-no-lineage",
  },
  {
    check: "4b",
    test: "No authentic position is ahead of the head or differs from the current history, and no authentic epoch or lineage is missing from the server's records",
    code: "cursor-outside-history",
    reason: null,
    ownerAlert: true,
    syncHold: true,
    reaction: "cold-start-after-hold",
  },
  {
    check: "5",
    test: "The epoch of the request, of every lineage and position it carries and of every revision reference it names equals the current epoch",
    code: "epoch-mismatch",
    reason: null,
    ownerAlert: false,
    syncHold: false,
    reaction: "cold-start",
  },
  {
    check: "6",
    test: "Nonce lineage is the device's current lineage",
    code: "identity-conflict",
    reason: "superseded-lineage",
    ownerAlert: true,
    syncHold: false,
    reaction: "stop-pair-again",
  },
  {
    check: "7",
    test: "Nonce counter is higher than the last accepted",
    code: "nonce-regressed",
    reason: null,
    ownerAlert: false,
    syncHold: false,
    reaction: "cold-start",
  },
  {
    check: "7",
    test: "Nonce counter is higher than the last accepted (an exact copy of the last accepted request)",
    code: "request-duplicate",
    reason: null,
    ownerAlert: false,
    syncHold: false,
    reaction: "ignore-continue",
  },
  {
    check: "8",
    test: "Cursor is at or above the retention floor",
    code: "cursor-expired",
    reason: null,
    ownerAlert: false,
    syncHold: false,
    reaction: "cold-start",
  },
  {
    check: "10",
    test: "Cursor is not lower than the last declared cursor",
    code: "cursor-regressed",
    reason: null,
    ownerAlert: false,
    syncHold: false,
    reaction: "cold-start",
  },
  {
    check: "11",
    test: "Request is well formed and its encryption-envelope field is empty",
    code: "envelope-unsupported",
    reason: null,
    ownerAlert: false,
    syncHold: false,
    reaction: "stop-update",
  },
  {
    check: "12",
    test: "A cold-start request names no base revision, delete or move, and no push or held-content confirmation arrives while the device's reconcile is open",
    code: "cold-start-violation",
    reason: null,
    ownerAlert: false,
    syncHold: false,
    reaction: "stop-report",
  },
];

/** The device's reaction to a rejection. Returns null for a code and reason Table R does not pair. */
export function deviceReaction(
  code: RejectionCode,
  reason: IdentityConflictReason | null = null,
): DeviceReaction | null {
  const row = TABLE_R.find((r) => r.code === code && r.reason === reason);
  return row === undefined ? null : row.reaction;
}

/** Cold-start requests skip these checks (note to Table R). Begin also skips 7. */
export const COLD_START_SKIPPED_CHECKS: readonly CheckId[] = ["4b", "5", "8", "10"];
