/**
 * The coverage floor (simulation-kernel section 9). `sim run` fails unless, across the budget,
 * every item of the catalogue below has occurred at least `COVERAGE_FLOOR` times:
 *
 * - every row of Tables E, M, C, V, B, D and K;
 * - every Table O outcome;
 * - every Table R check, Check 4b's sequence-matched, check-differs branch as its own item, and
 *   every skip rule of the note to Table R;
 * - every registered fault type crossed with every operation kind;
 * - the rows of Tables D, E and V once more per origin, for exactly the reachable combinations of
 *   section 9's table, and no other.
 *
 * Counts come from what really happened, never from what a machine says about itself: the ghost
 * ledger's record of server decisions, commits, rejections, owner actions, crashes and destroyed
 * stores (`ledgerCoverage`). Some items have no evidence in the ledger yet, such as a skip rule the
 * server applied silently, or a message fault injected in the network. Those are listed by
 * `unobservedCoverageReason`, and the floor report keeps them apart from items that were observable
 * and simply happened too rarely, so a run cannot pass by not measuring.
 *
 * Keys are plain strings, so per-seed counts can cross a worker thread and be summed:
 *
 * | Item | Key |
 * |---|---|
 * | Table row | `table:E:4` |
 * | Table row per origin | `table:E:4@web` |
 * | Outcome | `outcome:committed` |
 * | Table R check | `check:R:4b`, and `check:R:4b-check-differs` |
 * | Skip rule | `skip:R:<rule>` |
 * | Fault and operation | `fault-op:<fault>:<operation kind>` |
 *
 * The run's own counts, such as `crash-point:S4`, are kept beside these and are not floor items.
 */
import {
  CHECK_ORDER,
  type CheckId,
  type ContentHash,
  type FileId,
  type HoldId,
  OUTCOMES,
  type Outcome,
  type RejectionCode,
  type VaultPath,
} from "@obsidockd/protocol";
import { FAULT_IDS, type FaultId } from "./faults/registry.js";
import type {
  CommitRecord,
  CommittedRevision,
  LedgerLog,
  LedgerOperationKind,
  SentOperation,
  ServerDecision,
} from "./ghost/ledger.js";
import type { CoverageCounts } from "./run.js";

/** How many times each item must occur across the budget. */
export const COVERAGE_FLOOR = 5;

/** The decision tables the floor counts, by their letter in the spec. */
export const COVERAGE_TABLES = ["E", "M", "C", "V", "B", "D", "K"] as const;
export type CoverageTable = (typeof COVERAGE_TABLES)[number];

/** Each table's rows, in the spec's order. */
export const TABLE_ROWS: { readonly [T in CoverageTable]: readonly string[] } = {
  E: ["1", "2", "3", "4", "5"],
  M: ["1", "2", "3", "4", "5"],
  C: ["1", "1a", "2", "3", "4", "5"],
  V: ["1", "2", "2a", "3", "4", "5", "6", "7"],
  B: ["1", "2", "3", "4", "5", "6"],
  D: ["1", "2", "3", "4", "5"],
  K: ["1", "1a", "2", "3", "4", "5", "6", "7"],
};

/** Who a change came from, for the per-origin counts. */
export const COVERAGE_ORIGINS = ["device", "owner", "web", "api", "disk"] as const;
export type CoverageOrigin = (typeof COVERAGE_ORIGINS)[number];

/**
 * Section 9's table: the rows of Tables E, V and D that can occur for each origin. A file
 * disappearing from disk never creates a delete, the disk watcher reports no moves, a disk change
 * names the last revision written so Table E row 1 cannot apply to it, and an owner's Accept
 * rechecks only rows 1 to 3 of Table D against a hold whose file and base were already known.
 */
export const REACHABLE_ORIGIN_ROWS: {
  readonly [T in "E" | "V" | "D"]: { readonly [O in CoverageOrigin]: readonly string[] };
} = {
  E: {
    device: ["1", "2", "3", "4", "5"],
    owner: ["2", "3", "4", "5"],
    web: ["1", "2", "3", "4", "5"],
    api: ["1", "2", "3", "4", "5"],
    disk: ["2", "3", "4", "5"],
  },
  V: {
    device: ["1", "2", "2a", "3", "4", "5", "6", "7"],
    owner: [],
    web: ["1", "2", "2a", "3", "4", "5", "6", "7"],
    api: ["1", "2", "2a", "3", "4", "5", "6", "7"],
    disk: [],
  },
  D: {
    device: ["1", "2", "3", "4", "5"],
    owner: ["2", "3", "5"],
    web: ["1", "2", "3", "4", "5"],
    api: ["1", "2", "3", "4", "5"],
    disk: [],
  },
};

/** Check 4b's sequence-matched, check-differs branch, counted as its own item (section 9). */
export const CHECK_4B_DIFFERS = "4b-check-differs";

/**
 * The skip rules in the note to Table R, one item for each rule the note states.
 */
export const TABLE_R_SKIP_RULES = [
  /** Check 4b is skipped when an epoch in the request is on record as an earlier epoch. */
  "earlier-epoch-skips-4b",
  /** A cold-start request that names a base, delete or move passes check 11 so check 12 rejects it. */
  "cold-start-violation-passes-11",
  /** Cold-start requests skip checks 4b, 5, 8 and 10. */
  "cold-start-skips-4b-5-8-10",
  /** Cold-start begin skips check 7. */
  "cold-start-begin-skips-7",
  /** Cold-start begin naming no lineage skips check 6. */
  "cold-start-begin-no-lineage-skips-6",
  /** Cold-start begin naming an authentic lineage the server has no record of skips check 6. */
  "cold-start-begin-unknown-lineage-skips-6",
  /** A cold-start begin repeating a known cold-start ID is answered after check 4a. */
  "repeated-cold-start-id-after-4a",
  /** After the secret is replaced, a value failing check 4a is answered with `epoch-mismatch`. */
  "replaced-secret-answers-epoch-mismatch",
  /** After the secret is replaced, a cold-start request's unverified epoch or position is dropped. */
  "replaced-secret-cold-start-drops-value",
  /** After the secret is replaced, a cold-start begin's unverified lineage is treated as none. */
  "replaced-secret-cold-start-begin-drops-lineage",
] as const;

/** The operation kinds a fault is crossed with: the eight operations of FR-018. */
export const COVERAGE_OPERATION_KINDS: readonly LedgerOperationKind[] = [
  "create",
  "edit",
  "merge",
  "conflict-copy",
  "move",
  "folder-move",
  "delete",
  "reconcile-offer",
];

// Keys.

export function tableRowKey(table: CoverageTable, row: string, origin?: CoverageOrigin): string {
  return origin === undefined ? `table:${table}:${row}` : `table:${table}:${row}@${origin}`;
}

export function outcomeKey(outcome: Outcome): string {
  return `outcome:${outcome}`;
}

export function checkKey(check: CheckId | typeof CHECK_4B_DIFFERS): string {
  return `check:R:${check}`;
}

export function skipRuleKey(rule: (typeof TABLE_R_SKIP_RULES)[number]): string {
  return `skip:R:${rule}`;
}

export function faultOperationKey(fault: FaultId, kind: LedgerOperationKind): string {
  return `fault-op:${fault}:${kind}`;
}

/**
 * Every item the floor requires, each once, in a fixed order: table rows, per-origin rows,
 * outcomes, checks, skip rules, then fault and operation pairs.
 */
export function coverageCatalogue(): readonly string[] {
  const items: string[] = [];
  for (const table of COVERAGE_TABLES) {
    for (const row of TABLE_ROWS[table]) items.push(tableRowKey(table, row));
  }
  for (const table of ["E", "V", "D"] as const) {
    for (const origin of COVERAGE_ORIGINS) {
      for (const row of REACHABLE_ORIGIN_ROWS[table][origin]) {
        items.push(tableRowKey(table, row, origin));
      }
    }
  }
  for (const outcome of OUTCOMES) items.push(outcomeKey(outcome));
  for (const check of CHECK_ORDER) items.push(checkKey(check));
  items.push(checkKey(CHECK_4B_DIFFERS));
  for (const rule of TABLE_R_SKIP_RULES) items.push(skipRuleKey(rule));
  for (const fault of FAULT_IDS) {
    for (const kind of COVERAGE_OPERATION_KINDS) items.push(faultOperationKey(fault, kind));
  }
  return items;
}

/** Fault types whose injection the ghost ledger records, so they can be counted per operation. */
export const LEDGER_OBSERVED_FAULTS: readonly FaultId[] = ["device-crash", "device-state-loss"];

/** Outcomes that never leave an operation record, so the ledger sees no decision (FR-022). */
const UNRECORDED_OUTCOMES: readonly Outcome[] = [
  "operation-id-reused",
  "content-missing",
  "retry-later",
];

/**
 * Why the kernel cannot count this item yet, or null when `ledgerCoverage` counts it. An item with
 * a reason stays below the floor until the evidence it needs is recorded, so the floor fails.
 */
export function unobservedCoverageReason(item: string): string | null {
  const [group, a, b] = item.split(":");
  if (group === "outcome" && UNRECORDED_OUTCOMES.includes(a as Outcome)) {
    return "the outcome leaves no operation record, and the ledger records no response outcome";
  }
  if (group === "check" && (b === "4a" || b === "6")) {
    return "both checks answer identity-conflict, and the ledger does not record the reason";
  }
  if (group === "check" && b === CHECK_4B_DIFFERS) {
    return "the ledger does not record which branch of check 4b rejected the request";
  }
  if (group === "skip")
    return "the server applies skip rules silently, and the ledger has no record";
  if (group === "fault-op" && !LEDGER_OBSERVED_FAULTS.includes(a as FaultId)) {
    return "the ledger does not record when this fault type is injected";
  }
  if (group === "table" && /^table:E:[35]@(disk|owner)$/.test(item)) {
    return "a disk or owner change has no operation record, and this row commits nothing of its own";
  }
  return null;
}

// Sums.

/** Adds `from` into `into`, key by key. */
export function addCoverage(into: Record<string, number>, from: CoverageCounts): void {
  for (const [key, count] of Object.entries(from)) into[key] = (into[key] ?? 0) + count;
}

/** The sum of several runs' counts. */
export function sumCoverage(all: Iterable<CoverageCounts>): CoverageCounts {
  const total: Record<string, number> = {};
  for (const counts of all) addCoverage(total, counts);
  return total;
}

export interface CoverageShortfall {
  readonly item: string;
  readonly count: number;
  /** Set when the kernel cannot count this item yet. */
  readonly unobserved?: string;
}

export interface CoverageFloorReport {
  readonly floor: number;
  /** True only when every catalogue item reached the floor. */
  readonly met: boolean;
  readonly items: number;
  /** Observable items that occurred fewer than `floor` times. */
  readonly missing: readonly CoverageShortfall[];
  /** Items the kernel cannot count yet. They also fail the floor. */
  readonly unobserved: readonly CoverageShortfall[];
}

/** Checks summed counts against the floor, item by item, in catalogue order. */
export function checkCoverageFloor(
  counts: CoverageCounts,
  floor: number = COVERAGE_FLOOR,
): CoverageFloorReport {
  const catalogue = coverageCatalogue();
  const missing: CoverageShortfall[] = [];
  const unobserved: CoverageShortfall[] = [];
  for (const item of catalogue) {
    const count = counts[item] ?? 0;
    if (count >= floor) continue;
    const reason = unobservedCoverageReason(item);
    if (reason === null) missing.push({ item, count });
    else unobserved.push({ item, count, unobserved: reason });
  }
  return {
    floor,
    met: missing.length === 0 && unobserved.length === 0,
    items: catalogue.length,
    missing,
    unobserved,
  };
}

// Counting from the ledger.

/** What `ledgerCoverage` needs beyond the ledger, read from the run's own configuration. */
export interface CoverageContext {
  /** The run's path interface: whether a path is inside the vault's synced set. */
  readonly inSyncedSet?: (path: VaultPath) => boolean;
  /** The server merge policy's view of a path's file type. */
  readonly mergeability?: (path: VaultPath) => "mergeable" | "opaque";
}

const REJECTION_CHECK: Partial<Record<RejectionCode, CheckId>> = {
  "version-unsupported": "1",
  "not-authorized": "2",
  "device-suspended": "3",
  "sync-unavailable": "4",
  "cursor-outside-history": "4b",
  // After a replaced secret, check 4a also answers `epoch-mismatch` (note to Table R).
  "epoch-mismatch": "5",
  "nonce-regressed": "7",
  "request-duplicate": "7",
  "cursor-expired": "8",
  "cursor-regressed": "10",
  "envelope-unsupported": "11",
  "cold-start-violation": "12",
};

const EDIT_ROWS: Partial<Record<Outcome, string>> = {
  "base-unknown": "1",
  revived: "2",
  "already-present": "3",
  committed: "4",
  stale: "5",
  // A server-origin edit decided stale commits its content as a conflict copy (FR-038).
  "conflict-copy": "5",
};

const FOLDER_MOVE_ROWS: Partial<Record<Outcome, string>> = {
  "base-unknown": "1",
  "path-rejected": "2",
  "already-present": "3",
  "move-stale": "4",
  "path-collision": "5",
  committed: "6",
};

const DELETE_ROWS: Partial<Record<Outcome, string>> = {
  "base-unknown": "1",
  "already-present": "2",
  "delete-stale": "3",
  "delete-held": "4",
  committed: "5",
};

/** The ledger, indexed once for the questions the classifier asks. */
class LedgerIndex {
  readonly sent = new Map<string, SentOperation>();
  readonly commitsByOperation = new Map<string, CommitRecord[]>();
  readonly decidedOperations = new Set<string>();
  readonly lastDecision = new Map<string, ServerDecision>();
  /** The hold each delete was held under, from its `delete-held` decision. */
  readonly heldUnder = new Map<string, HoldId>();
  /** When the owner accepted each hold. */
  readonly accepted = new Map<string, number>();

  readonly log: LedgerLog;

  constructor(log: LedgerLog) {
    this.log = log;
    for (const sent of log.sent)
      if (!this.sent.has(sent.operationId)) this.sent.set(sent.operationId, sent);
    for (const commit of log.commits) {
      const list = this.commitsByOperation.get(commit.operationId) ?? [];
      list.push(commit);
      this.commitsByOperation.set(commit.operationId, list);
    }
    for (const decision of log.decisions) {
      this.decidedOperations.add(decision.operationId);
      this.lastDecision.set(decision.operationId, decision);
      if (decision.outcome === "delete-held" && decision.holdId !== null) {
        this.heldUnder.set(decision.operationId, decision.holdId);
      }
    }
    for (const action of log.ownerActions) {
      if (
        action.action === "accept" &&
        action.target !== null &&
        !this.accepted.has(action.target)
      ) {
        this.accepted.set(action.target, action.at);
      }
    }
  }

  /** The file's latest revision committed before `at`, by commit order. */
  latestRevision(file: FileId, at: number): CommittedRevision | null {
    let latest: CommittedRevision | null = null;
    for (const commit of this.log.commits) {
      if (commit.at >= at) break;
      for (const revision of commit.revisions) if (revision.file === file) latest = revision;
    }
    return latest;
  }
}

function outsideSet(path: VaultPath | null, context: CoverageContext): boolean | null {
  if (path === null || context.inSyncedSet === undefined) return null;
  return !context.inSyncedSet(path);
}

/** The table and row a recorded decision took, or null when the evidence cannot tell. */
function decisionRow(
  decision: ServerDecision,
  index: LedgerIndex,
  context: CoverageContext,
): { readonly table: CoverageTable; readonly row: string } | null {
  const { outcome } = decision;
  const sent = index.sent.get(decision.operationId) ?? null;
  const row = (table: CoverageTable, r: string | null | undefined) =>
    r === null || r === undefined ? null : { table, row: r };
  switch (decision.kind) {
    case "edit":
      return row("E", EDIT_ROWS[outcome]);
    case "merge": {
      if (outcome === "base-unknown") return row("M", "1");
      if (outcome === "stale") return row("M", "2");
      if (outcome === "merged") return row("M", "5");
      if (outcome !== "merge-rejected" || context.mergeability === undefined) return null;
      const path =
        decision.path ??
        (decision.file === null
          ? null
          : (index.latestRevision(decision.file, decision.at)?.path ?? null));
      if (path === null) return null;
      return row("M", context.mergeability(path) === "opaque" ? "3" : "4");
    }
    case "create": {
      if (outcome === "path-rejected") {
        const outside = outsideSet(sent?.path ?? decision.path, context);
        return outside === null ? null : row("C", outside ? "1a" : "1");
      }
      const rows: Partial<Record<Outcome, string>> = {
        "path-collision": "2",
        "already-present": "3",
        "conflict-copy": "4",
        committed: "5",
      };
      return row("C", rows[outcome]);
    }
    case "move": {
      if (outcome === "base-unknown") return row("V", "1");
      if (outcome === "path-rejected") return row("V", "2");
      if (outcome === "delete-held" || outcome === "delete-stale") return row("V", "2a");
      const deletedByCommit = (index.commitsByOperation.get(decision.operationId) ?? []).some(
        (commit) => commit.revisions.some((revision) => revision.state === "deleted"),
      );
      if (deletedByCommit || outsideSet(sent?.path ?? null, context) === true)
        return row("V", "2a");
      if (outcome === "move-stale") {
        if (decision.file === null) return null;
        const latest = index.latestRevision(decision.file, decision.at);
        return row("V", latest?.state === "deleted" ? "3" : "5");
      }
      const rows: Partial<Record<Outcome, string>> = {
        "already-present": "4",
        "path-collision": "6",
        committed: "7",
      };
      return row("V", rows[outcome]);
    }
    case "folder-move":
      return row("B", FOLDER_MOVE_ROWS[outcome]);
    case "delete":
      return row("D", DELETE_ROWS[outcome]);
    case "reconcile-offer": {
      if (outcome === "path-rejected") {
        const outside = outsideSet(sent?.path ?? decision.path, context);
        return outside === null ? null : row("K", outside ? "1a" : "1");
      }
      if (outcome === "already-present") {
        // Row 3 names the conflict copy, at a path other than the offered one.
        const copy =
          sent !== null &&
          sent.path !== null &&
          decision.path !== null &&
          decision.path !== sent.path;
        return row("K", copy ? "3" : "2");
      }
      const rows: Partial<Record<Outcome, string>> = {
        "matched-history": "4",
        "conflict-copy": "5",
        "held-local": "6",
        committed: "7",
      };
      return row("K", rows[outcome]);
    }
    default:
      return null;
  }
}

/** Who a recorded decision came from, or null when the evidence cannot tell. */
function decisionOrigin(decision: ServerDecision, index: LedgerIndex): CoverageOrigin | null {
  const hold = index.heldUnder.get(decision.operationId);
  if (hold !== undefined && decision.outcome !== "delete-held") {
    const acceptedAt = index.accepted.get(hold);
    if (acceptedAt !== undefined && acceptedAt < decision.at) return "owner";
  }
  if (decision.device !== null) return "device";
  // A web, API or disk change names the revision its initiator read (FR-038).
  let change: LedgerLog["serverOriginChanges"][number] | null = null;
  for (const candidate of index.log.serverOriginChanges) {
    if (candidate.at >= decision.at) break;
    if (decision.base === null || candidate.base !== decision.base) continue;
    if (candidate.file !== null && decision.file !== null && candidate.file !== decision.file)
      continue;
    change = candidate;
  }
  if (change !== null) return change.origin === "disk-watcher" ? "disk" : change.origin;
  for (const commit of index.commitsByOperation.get(decision.operationId) ?? []) {
    for (const revision of commit.revisions) {
      switch (revision.origin) {
        case "web":
        case "api":
          return revision.origin;
        case "server-disk":
          return "disk";
        case "restore":
          return "owner";
        default:
      }
    }
  }
  return null;
}

/**
 * Table E rows of disk and owner changes, which commit no operation record and so leave no
 * decision: a revision of an existing file that revives it (row 2) or changes its content (row 4).
 */
function recordlessEditRows(index: LedgerIndex, bump: (key: string) => void): void {
  const latest = new Map<FileId, { state: string; contentHash: ContentHash }>();
  for (const commit of index.log.commits) {
    const recordless = !index.decidedOperations.has(commit.operationId);
    for (const revision of commit.revisions) {
      const before = latest.get(revision.file);
      latest.set(revision.file, revision);
      if (!recordless || revision.role !== "current" || revision.state !== "live") continue;
      const origin =
        revision.origin === "server-disk" ? "disk" : revision.origin === "restore" ? "owner" : null;
      if (origin === null || before === undefined) continue;
      let row: string | null = null;
      if (before.state === "deleted") row = "2";
      else if (before.contentHash !== revision.contentHash) row = "4";
      if (row === null) continue;
      bump(tableRowKey("E", row));
      bump(tableRowKey("E", row, origin));
    }
  }
}

/**
 * Fault and operation pairs the ledger can see: a fault counts against an operation only when it
 * is injected between that operation's first send and its final outcome (section 9).
 */
function faultOperationPairs(index: LedgerIndex, bump: (key: string) => void): void {
  const { log } = index;
  for (const [operationId, sent] of index.sent) {
    const decision = index.lastDecision.get(operationId);
    if (decision === undefined) continue;
    const inWindow = (event: { at: number; device: string }) =>
      event.device === sent.device && event.at > sent.at && event.at < decision.at;
    if (log.crashes.some(inWindow)) bump(faultOperationKey("device-crash", sent.kind));
    if (log.storesDestroyed.some(inWindow)) bump(faultOperationKey("device-state-loss", sent.kind));
  }
}

/** Whether a table, row and origin is one of section 9's reachable combinations. */
export function isReachableOrigin(
  table: CoverageTable,
  row: string,
  origin: CoverageOrigin,
): boolean {
  if (table !== "E" && table !== "V" && table !== "D") return false;
  return REACHABLE_ORIGIN_ROWS[table][origin].includes(row);
}

/**
 * Counts one run's floor items from its ghost ledger. A combination outside section 9's reachable
 * set is counted under `unreachable:` so a report can show it, and never as a floor item.
 */
export function ledgerCoverage(log: LedgerLog, context: CoverageContext = {}): CoverageCounts {
  const counts: Record<string, number> = {};
  const bump = (key: string) => {
    counts[key] = (counts[key] ?? 0) + 1;
  };
  const index = new LedgerIndex(log);
  for (const decision of log.decisions) {
    bump(outcomeKey(decision.outcome));
    const found = decisionRow(decision, index, context);
    if (found === null) continue;
    bump(tableRowKey(found.table, found.row));
    if (found.table !== "E" && found.table !== "V" && found.table !== "D") continue;
    const origin = decisionOrigin(decision, index);
    if (origin === null) continue;
    const key = tableRowKey(found.table, found.row, origin);
    bump(isReachableOrigin(found.table, found.row, origin) ? key : `unreachable:${key}`);
  }
  recordlessEditRows(index, bump);
  for (const rejection of log.rejections) {
    const check = REJECTION_CHECK[rejection.code];
    if (check !== undefined) bump(checkKey(check));
  }
  faultOperationPairs(index, bump);
  return counts;
}
