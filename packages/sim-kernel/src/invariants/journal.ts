/**
 * INV-3 (no delete without an explicit delete), INV-4 (no corrupted output), INV-5 (exactly-once
 * effect), INV-6 (total order) and INV-8 (rejection is pure), from simulation-kernel section 5.
 */
import type { DeviceId, EpochId, OperationId, Outcome } from "@obsidockd/protocol";
import type {
  CommitRecord,
  DeliveredEntry,
  DeviceRecordView,
  GhostLedger,
  PlainValue,
  RejectionRecord,
  RemoveLocalCopyChoice,
  ServerDecision,
} from "../ghost/ledger.js";
import { type Memo, NO_MEMO } from "../memo.js";
import {
  type DeleteTrace,
  finding,
  firstDifference,
  justifyHeldRemoval,
  removalsInOrder,
  traceDeletes,
} from "./shared.js";
import type { InvariantFinding, LocalRemoval, TrueRevision, TrueState } from "./types.js";

function checkDeleteTrace(trace: DeleteTrace): InvariantFinding[] {
  const name = `delete revision ${trace.revision.revisionId} of file ${trace.revision.file}`;
  if (trace.failure !== null) {
    return [finding("INV-3", "untraced-delete", `${name}: ${trace.failure}`)];
  }
  if (trace.namedBase === null) {
    return [finding("INV-3", "no-base", `${name} names no base revision`)];
  }
  const latest = trace.revision.lineBefore[trace.revision.lineBefore.length - 1];
  if (latest === undefined || latest.revisionId !== trace.namedBase) {
    return [
      finding(
        "INV-3",
        "base-not-latest",
        `${name} names base ${trace.namedBase}, but the latest revision at commit was ${String(latest?.revisionId)}`,
      ),
    ];
  }
  return [];
}

function insideReconcile(ledger: GhostLedger, device: DeviceId, at: number): boolean {
  let open = false;
  const events = [
    ...ledger.log.reconcileStarts.map((e) => ({ at: e.at, device: e.device, open: true })),
    ...ledger.log.reconcileFinishes.map((e) => ({ at: e.at, device: e.device, open: false })),
  ].sort((a, b) => a.at - b.at);
  for (const event of events) {
    if (event.at > at) break;
    if (event.device === device) open = event.open;
  }
  return open;
}

/**
 * FR-030: a device's local file becomes the conflict copy once the copy is acknowledged, and the
 * ledger keeps that adopted file under the original's logical file. So a journaled delete of the
 * copy file, delivered at the path the removal emptied, deletes the adopted file when this device's
 * conflict copy of a version of that logical file was acknowledged as the copy before the delete
 * was delivered (`GhostIdentity.adoptedCopy`). So does one whose removal emptied the path the user's
 * own renames had taken the adopted copy to from there (`adoptedCopyMovedTo`).
 */
function deletesAdoptedCopy(
  ledger: GhostLedger,
  device: DeviceId,
  removal: LocalRemoval,
  entry: DeleteTold,
): boolean {
  if (removal.logical === null || entry.file === null) return false;
  if (entry.path !== removal.path && !ledger.adoptedCopyMovedTo(device, entry.file, removal)) {
    return false;
  }
  return ledger.identity.adoptedCopy(device, removal.logical, entry.file, entry.at);
}

/** A delete a device was told of: a pulled entry, or a download answer naming it as current. */
type DeleteTold = Pick<DeliveredEntry, "at" | "file" | "revision" | "path">;

/** Null when the removal applied a journaled delete delivered to this device, otherwise why not. */
function journaledDeleteProblem(
  ledger: GhostLedger,
  device: DeviceId,
  removal: LocalRemoval,
): string | null {
  const logical = removal.logical === null ? null : ledger.identity.canonical(removal.logical);
  const told: readonly DeleteTold[] = [
    ...ledger.log.delivered.filter((e) => e.device === device && e.kind === "delete"),
    ...ledger.deletesAnswered(device, removal.at),
    ...ledger.deletesInherited(device, removal.at),
  ];
  const delivered = told.filter(
    (entry) =>
      entry.at < removal.at &&
      (logical !== null
        ? entry.file !== null &&
          (ledger.identity.linkOf(entry.file) === logical ||
            deletesAdoptedCopy(ledger, device, removal, entry) ||
            ledger.writtenForFile(device, removal, entry.file) ||
            ledger.boundByHashFor(device, removal, entry.file))
        : entry.path === removal.path),
  );
  if (delivered.length === 0) return "no journaled delete of this file reached the device first";
  let problem = "the delivered entry matches no committed delete revision";
  for (const entry of delivered) {
    const revision = entry.revision === null ? null : ledger.revision(entry.revision);
    if (revision === null || revision.state !== "deleted") continue;
    const known =
      revision.contentHash === removal.contentHash ||
      revision.lineBefore.some((earlier) => earlier.contentHash === removal.contentHash);
    if (known) return null;
    problem = `the removed content ${removal.contentHash} is no revision of the deleted file`;
  }
  return problem;
}

/** INV-3, asserted at every step. */
export function checkInv3(
  state: TrueState,
  ledger: GhostLedger,
  memo: Memo = NO_MEMO,
): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  for (const trace of traceDeletes(ledger, memo)) out.push(...checkDeleteTrace(trace));

  for (const device of state.devices) {
    const used = new Set<RemoveLocalCopyChoice>();
    for (const removal of removalsInOrder(device)) {
      const name = `device ${device.device} removed ${removal.path} (${removal.contentHash})`;
      if (insideReconcile(ledger, device.device, removal.at)) {
        out.push(finding("INV-3", "reconcile-removal", `${name} during a cold-start reconcile`));
        continue;
      }
      const journaled = journaledDeleteProblem(ledger, device.device, removal);
      if (journaled === null) continue;
      const held = justifyHeldRemoval(ledger, device.device, removal, used);
      if (held.ok) continue;
      out.push(
        finding(
          "INV-3",
          "local-removal",
          `${name} without a journaled delete (${journaled}) or a confirmed remove-local-copy (${held.reason})`,
        ),
      );
    }
  }
  return out;
}

/** Merge output, by what the wire carried and not only by the commit's own label (R3-C9). */
function isMergeOutput(ledger: GhostLedger, revision: TrueRevision): boolean {
  if (revision.role === "device-version") return false;
  if (ledger.sentOperation(revision.operationId)?.kind === "merge") return true;
  return revision.role === "merged" || revision.entryKind === "merge";
}

function checkRevisionOutput(
  state: TrueState,
  ledger: GhostLedger,
  revision: TrueRevision,
): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  const name = `revision ${revision.revisionId} (${revision.contentHash})`;

  if (isMergeOutput(ledger, revision)) {
    const verdicts = ledger.log.mergeVerdicts.filter((v) => v.revision === revision.revisionId);
    const verdict = verdicts[verdicts.length - 1];
    if (verdict === undefined) {
      out.push(finding("INV-4", "merge-unjudged", `${name}: the oracle never judged this merge`));
    } else if (verdict.verdict === "invalid") {
      out.push(finding("INV-4", "merge-invalid", `${name} fails the oracle's merge validator`));
    } else if (verdict.verdict === "opaque") {
      out.push(finding("INV-4", "merge-opaque", `${name} is merged text for an opaque file type`));
    }
  }

  const blob = state.server.blobs.find((b) => b.contentHash === revision.contentHash);
  if (blob?.readable === true && blob.bytesHash !== revision.contentHash) {
    out.push(
      finding("INV-4", "bytes-differ", `${name} has stored bytes hashing to ${blob.bytesHash}`),
    );
  }

  // A short prefix can equal a whole file the simulated user really saved.
  const savedWhole = ledger.log.saves.some((s) => s.contentHash === revision.contentHash);
  // A merge the oracle judged whole was committed before a later version it grew into was cut off at
  // its very length, so that transfer is not what the merge holds (seed 1069).
  const mergedWhole = isMergeOutput(ledger, revision)
    ? ledger.log.mergeVerdicts.findLast((v) => v.revision === revision.revisionId)
    : undefined;
  const cutOff = mergedWhole?.verdict === "valid" ? mergedWhole.at : Number.POSITIVE_INFINITY;
  if (
    !savedWhole &&
    ledger.log.partialTransfers.some((p) => p.contentHash === revision.contentHash && p.at < cutOff)
  ) {
    out.push(finding("INV-4", "partial-transfer", `${name} holds a partial transfer`));
  }

  if (
    revision.entryKind !== "conflict-copy" &&
    ledger.log.tornWrites.some((t) => t.contentHash === revision.contentHash)
  ) {
    out.push(
      finding(
        "INV-4",
        "torn-write",
        `${name} holds bytes the vault double marked as a torn write, in a ${revision.entryKind} entry`,
      ),
    );
  }
  return out;
}

/** INV-4, asserted at every commit. */
export function checkInv4(
  state: TrueState,
  ledger: GhostLedger,
  memo: Memo = NO_MEMO,
): InvariantFinding[] {
  const { revisions, blobs } = state.server;
  const { saves, partialTransfers, tornWrites, sent, mergeVerdicts } = ledger.log;
  const read = [
    revisions,
    blobs,
    saves.length,
    partialTransfers.length,
    tornWrites.length,
    sent.length,
    mergeVerdicts.length,
  ];
  // Each revision is judged on its own, so one judged under the same inputs is not judged again.
  const out: InvariantFinding[] = [];
  memo.fold(
    "INV-4",
    revisions,
    read.slice(1),
    () => null,
    (_none, revision) => {
      out.push(...checkRevisionOutput(state, ledger, revision));
    },
  );
  return out;
}

/** Outcomes an operation record never holds (FR-022, FR-025, data-model 2.8). */
const UNRECORDED_OUTCOMES: readonly Outcome[] = [
  "content-missing",
  "retry-later",
  "operation-id-reused",
];

function isRecordedOutcome(outcome: Outcome): boolean {
  return !UNRECORDED_OUTCOMES.includes(outcome);
}

/** What INV-5 has judged of the decisions, kept by the kernel's memo between checkpoints. */
interface DecisionsJudged {
  generation: number;
  /** The operation records the decisions were judged against, and their outcomes by operation. */
  source: TrueState["server"]["operationRecords"] | null;
  records: Map<OperationId, Outcome>;
  decided: Map<string, Outcome>;
  visited: number;
  /** The decisions of this generation with a recorded outcome, by their place in the log. */
  byOperation: Map<OperationId, number[]>;
}

function noDecisionsJudged(): DecisionsJudged {
  return {
    generation: -1,
    source: null,
    records: new Map(),
    decided: new Map(),
    visited: 0,
    byOperation: new Map(),
  };
}

/** The records the table added since `known`, or null when it changed in any other way. */
function recordsAdded(
  known: ReadonlyMap<OperationId, Outcome>,
  records: TrueState["server"]["operationRecords"],
): TrueState["server"]["operationRecords"] | null {
  const added: TrueState["server"]["operationRecords"][number][] = [];
  const addedIds = new Set<OperationId>();
  for (const record of records) {
    const outcome = known.get(record.operationId);
    if (outcome === undefined && !addedIds.has(record.operationId)) {
      added.push(record);
      addedIds.add(record.operationId);
    } else if (outcome !== record.outcome) {
      return null;
    }
  }
  return records.length === known.size + added.length ? added : null;
}

/**
 * The decisions INV-5 must judge now, in log order, each with its place in the log: those not judged
 * yet, and those whose operation gained its record since. Anything else that changed the records,
 * or a new generation, judges every decision again.
 */
function decisionsToJudge(
  judged: DecisionsJudged,
  state: TrueState,
  ledger: GhostLedger,
): (ServerDecision & { readonly index: number })[] {
  const { operationRecords } = state.server;
  const { decisions } = ledger.log;
  // A new generation judges everything again, as a first judgement does.
  if (judged.generation !== ledger.generation) judged.source = null;
  const added =
    judged.source === null
      ? null
      : judged.source === operationRecords
        ? []
        : recordsAdded(judged.records, operationRecords);
  if (added === null) {
    Object.assign(judged, noDecisionsJudged(), {
      generation: ledger.generation,
      records: new Map(operationRecords.map((record) => [record.operationId, record.outcome])),
    });
  }
  const again: number[] = [];
  for (const record of added ?? []) {
    judged.records.set(record.operationId, record.outcome);
    again.push(...(judged.byOperation.get(record.operationId) ?? []));
  }
  judged.source = operationRecords;
  const unjudged = decisions
    .slice(judged.visited)
    .map((_decision, offset) => judged.visited + offset);
  const indexes = [...again.sort((a, b) => a - b), ...unjudged];
  return indexes.map((index) => ({ ...(decisions[index] as ServerDecision), index }));
}

/**
 * INV-5, asserted at every commit. With the kernel's memo, each part runs only when what it reads
 * has changed, and the commits are visited once each while the decisions and sends stay the same.
 */
export function checkInv5(
  state: TrueState,
  ledger: GhostLedger,
  memo: Memo = NO_MEMO,
): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  const { operationRecords, revisions, journal } = state.server;
  const { decisions, commits, sent } = ledger.log;

  if (memo.changed("INV-5/records", [operationRecords])) {
    const seen = new Set<OperationId>();
    for (const record of operationRecords) {
      if (!isRecordedOutcome(record.outcome)) {
        out.push(
          finding(
            "INV-5",
            "unrecordable-outcome",
            `operation ${record.operationId} has a record holding ${record.outcome}, which is never recorded`,
          ),
        );
      }
      if (seen.has(record.operationId)) {
        out.push(
          finding(
            "INV-5",
            "duplicate-record",
            `operation ${record.operationId} has more than one operation record`,
          ),
        );
      }
      seen.add(record.operationId);
    }
  }

  const judged = memo.state("INV-5/decisions", noDecisionsJudged);
  for (const decision of decisionsToJudge(judged, state, ledger)) {
    if (decision.index >= judged.visited) {
      // Only a decision not judged before can be a second outcome.
      if (!isRecordedOutcome(decision.outcome)) continue;
      const key = `${decision.generation}/${decision.operationId}`;
      const earlier = judged.decided.get(key);
      if (earlier !== undefined && earlier !== decision.outcome) {
        out.push(
          finding(
            "INV-5",
            "two-outcomes",
            `operation ${decision.operationId} was decided ${earlier} and then ${decision.outcome}`,
          ),
        );
      }
      judged.decided.set(key, decision.outcome);
      if (decision.generation !== ledger.generation) continue;
      const known = judged.byOperation.get(decision.operationId) ?? [];
      judged.byOperation.set(decision.operationId, [...known, decision.index]);
    }
    const stored = judged.records.get(decision.operationId);
    if (stored !== undefined && stored !== decision.outcome) {
      out.push(
        finding(
          "INV-5",
          "record-differs",
          `operation ${decision.operationId} was decided ${decision.outcome} but its record holds ${stored}`,
        ),
      );
    }
  }
  judged.visited = decisions.length;

  // Decisions are only ever added, so a commit found decided stays decided. A send can come after
  // its commit, so a new send judges every commit again.
  const decidedIn = memo.fold(
    "INV-5/decided-in",
    decisions,
    [],
    () => new Set<string>(),
    (keys, decision) => {
      keys.add(`${decision.generation}/${decision.operationId}`);
    },
  );
  memo.fold(
    "INV-5/commits",
    commits,
    [decidedIn, sent.length],
    () => new Map<string, CommitRecord>(),
    (effects, commit) => {
      const key = `${commit.generation}/${commit.operationId}`;
      const earlier = effects.get(key);
      if (earlier !== undefined) {
        out.push(
          finding(
            "INV-5",
            "two-effects",
            `operation ${commit.operationId} has journal effects at sequences ${earlier.seq} and ${commit.seq}`,
          ),
        );
      }
      effects.set(key, commit);
      // A commit of an operation seen on the wire must say how it was decided (R3-C8).
      if (ledger.sentOperation(commit.operationId) !== null && !decidedIn.has(key)) {
        out.push(
          finding(
            "INV-5",
            "commit-without-record",
            `operation ${commit.operationId} committed sequence ${commit.seq} with no operation record`,
          ),
        );
      }
    },
  );

  // The ledger never forgets a revision it saw committed, so a revision found known stays known.
  memo.fold(
    "INV-5/revisions",
    revisions,
    [],
    () => null,
    (_none, revision) => {
      if (ledger.revision(revision.revisionId) !== null) return;
      out.push(
        finding(
          "INV-5",
          "revision-unjournaled",
          `revision ${revision.revisionId} of file ${revision.file} is stored, but no journal entry the ledger saw committed it`,
        ),
      );
    },
  );

  memo.fold(
    "INV-5/journal",
    journal,
    [],
    () => new Set<OperationId>(),
    (inJournal, entry) => {
      if (inJournal.has(entry.operationId)) {
        out.push(
          finding(
            "INV-5",
            "two-entries",
            `operation ${entry.operationId} appears twice in the journal, again at sequence ${entry.seq}`,
          ),
        );
      }
      inJournal.add(entry.operationId);
    },
  );
  return out;
}
function checkIssuedPositions(ledger: GhostLedger, memo: Memo): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  memo.fold(
    "INV-6/issued",
    ledger.log.commits,
    [],
    () => ({
      lastBySegment: new Map<string, bigint>(),
      checksBySeq: new Map<bigint, Set<string>>(),
    }),
    ({ lastBySegment, checksBySeq }, commit) => {
      const segment = `${commit.generation}/${commit.epoch}`;
      const last = lastBySegment.get(segment);
      if (last !== undefined && commit.seq <= last) {
        out.push(
          finding(
            "INV-6",
            "sequence-order",
            `sequence ${commit.seq} was issued after ${last} in epoch ${commit.epoch}`,
          ),
        );
      }
      lastBySegment.set(segment, commit.seq);

      const checks = checksBySeq.get(commit.seq) ?? new Set<string>();
      if (checks.has(commit.check)) {
        out.push(
          finding(
            "INV-6",
            "position-reused",
            `sequence ${commit.seq} was issued again with the same history check ${commit.check}`,
          ),
        );
      }
      checks.add(commit.check);
      checksBySeq.set(commit.seq, checks);
    },
  );
  return out;
}

/** A `sequence-exhausted` hold assigns nothing from the moment it begins (data-model N6). */
function checkSequenceHold(ledger: GhostLedger, memo: Memo): InvariantFinding[] {
  const { commits, syncHolds } = ledger.log;
  const since = memo.changed("INV-6/hold", [syncHolds.length, commits.length])
    ? ledger.sequenceHoldSince()
    : null;
  if (since === null) return [];
  return commits
    .filter((commit) => commit.at > since)
    .map((commit) =>
      finding(
        "INV-6",
        "sequence-after-hold",
        `sequence ${commit.seq} was assigned after the sequence-exhausted hold began`,
      ),
    );
}

function checkTrueJournal(state: TrueState, memo: Memo): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  memo.fold(
    "INV-6/journal",
    state.server.journal,
    [],
    () => new Map<EpochId, bigint>(),
    (last, entry) => {
      const previous = last.get(entry.epoch);
      if (previous !== undefined && entry.seq <= previous) {
        out.push(
          finding(
            "INV-6",
            "journal-order",
            `the journal holds sequence ${entry.seq} after ${previous} in epoch ${entry.epoch}`,
          ),
        );
      }
      last.set(entry.epoch, entry.seq);
    },
  );
  return out;
}
function checkDeviceApplies(state: TrueState, ledger: GhostLedger, memo: Memo): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  const { reconcileStarts, reconcileFinishes, applied: appliedLog } = ledger.log;
  for (const device of state.devices) {
    // The applied position is durable, so a crash or restart does not reset it. A reconcile does:
    // it removes every binding as it starts and binds the manifest's files, each at the sequence of
    // its last entry, in the manifest's order and still under the epoch it held before. Those
    // bindings are not entries applied in order, so they are not judged, and the order starts again
    // when it finishes.
    const resets = reconcileFinishes
      .filter((event) => event.device === device.device)
      .map((event) => event.at);
    memo.fold(
      `INV-6/applies/${device.device}`,
      appliedLog,
      [reconcileStarts.length, reconcileFinishes.length],
      () => new Map<EpochId, { seq: bigint; at: number; seen: Set<bigint> }>(),
      (last, applied) => {
        if (applied.device !== device.device) return;
        const previous = last.get(applied.epoch);
        const reset =
          previous !== undefined && resets.some((at) => at > previous.at && at < applied.at);
        const binding = insideReconcile(ledger, device.device, applied.at);
        const seen = previous === undefined || reset ? new Set<bigint>() : previous.seen;
        if (
          previous !== undefined &&
          !reset &&
          !binding &&
          applied.seq <= previous.seq &&
          !redeliveredFirstApply(ledger, applied, previous.at, seen)
        ) {
          out.push(
            finding(
              "INV-6",
              "apply-order",
              `device ${device.device} applied sequence ${applied.seq} after ${previous.seq}`,
            ),
          );
        }
        seen.add(applied.seq);
        last.set(applied.epoch, { seq: applied.seq, at: applied.at, seen });
      },
    );
  }
  return out;
}

/**
 * An entry the device applies for the first time after its page was delivered again from the
 * cursor. The cursor moves only once a page is done (FR-047, FR-054), so a page cut short, by a
 * crash or a failed transfer, is delivered again from the cursor, and its entries are applied in
 * order from there. An entry the device left alone the first time, such as one the rules then
 * excluded, is applied on that delivery, below a later entry of the first (seeds 109 and 560). An
 * entry the device already applied is never applied again, and one never delivered again is not
 * excused.
 */
function redeliveredFirstApply(
  ledger: GhostLedger,
  applied: {
    readonly device: DeviceId;
    readonly epoch: EpochId;
    readonly seq: bigint;
    readonly at: number;
  },
  since: number,
  seen: ReadonlySet<bigint>,
): boolean {
  if (seen.has(applied.seq)) return false;
  return ledger.log.delivered.some(
    (entry) =>
      entry.device === applied.device &&
      entry.epoch === applied.epoch &&
      entry.seq === applied.seq &&
      entry.at > since &&
      entry.at < applied.at,
  );
}

/**
 * Every entry committed in this history stays in the journal, except one that retention compacted
 * lawfully (FR-012). A commit from before a rollback counts only while its revisions are still on
 * their files' lines, which is what a rollback removes.
 */
function checkJournalKept(state: TrueState, ledger: GhostLedger, memo: Memo): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  const { compactions, commits } = ledger.log;
  memo.fold(
    "INV-6/compactions",
    compactions,
    [],
    () => null,
    (_none, compaction) => {
      if (compaction.lawful) return;
      out.push(
        finding(
          "INV-6",
          "unlawful-compaction",
          `compaction removed the entry at sequence ${compaction.seq}, which FR-012 protects`,
        ),
      );
    },
  );
  // A journal that only grew still holds every entry it held, so a commit found kept stays kept. An
  // entry is keyed by its sequence and its operation, so one rewritten in place to another operation
  // at a committed sequence is not taken for the committed one; replacing an entry object also
  // breaks the fold's prefix, so the set is rebuilt.
  const stored = memo.fold(
    "INV-6/stored",
    state.server.journal,
    [],
    () => new Set<string>(),
    (kept, entry) => {
      kept.add(`${entry.seq}/${entry.operationId}`);
    },
  );
  // A rollback moves the generation, the one change that takes a revision off its file's line.
  memo.fold(
    "INV-6/kept",
    commits,
    [stored, compactions.length, ledger.generation],
    () => null,
    (_none, commit) => {
      if (stored.has(`${commit.seq}/${commit.operationId}`)) return;
      const inHistory =
        commit.generation === ledger.generation ||
        commit.revisions.some((revision) => ledger.lineOf(revision.file).includes(revision));
      if (!inHistory) return;
      const compacted = compactions.some(
        (compaction) =>
          compaction.seq === commit.seq && compaction.operationId === commit.operationId,
      );
      if (compacted) return;
      out.push(
        finding(
          "INV-6",
          "entry-lost",
          `the entry at sequence ${commit.seq} of operation ${commit.operationId} left the journal without a compaction`,
        ),
      );
    },
  );
  return out;
}
/** INV-6, asserted at every commit and apply. */
export function checkInv6(
  state: TrueState,
  ledger: GhostLedger,
  memo: Memo = NO_MEMO,
): InvariantFinding[] {
  return [
    ...checkIssuedPositions(ledger, memo),
    ...checkSequenceHold(ledger, memo),
    ...checkTrueJournal(state, memo),
    ...checkDeviceApplies(state, ledger, memo),
    ...checkJournalKept(state, ledger, memo),
  ];
}
function compareRecord(
  rejection: RejectionRecord,
  clause: string,
  label: string,
  before: PlainValue,
  after: PlainValue,
): InvariantFinding[] {
  const difference = firstDifference(before, after);
  if (difference === null) return [];
  return [
    finding(
      "INV-8",
      clause,
      `the ${rejection.code} rejection of device ${rejection.device} changed the ${label} at ${difference}`,
    ),
  ];
}

function compareDeviceRecord(
  rejection: RejectionRecord,
  before: DeviceRecordView,
  after: DeviceRecordView,
): InvariantFinding[] {
  return [
    ...compareRecord(
      rejection,
      "nonce",
      `nonce record of ${before.device}`,
      before.nonce,
      after.nonce,
    ),
    ...compareRecord(
      rejection,
      "cursor",
      `cursor record of ${before.device}`,
      before.cursor,
      after.cursor,
    ),
    ...compareRecord(
      rejection,
      "device-record",
      `device record of ${before.device}`,
      before.other,
      after.other,
    ),
  ];
}

/** No value: null, false or an empty list, or an object whose every field is none of these. */
function blank(value: PlainValue, key: string | null = null): boolean {
  // The vault a record belongs to is where it is kept, not something recorded about the device.
  if (key === "vaultId") return true;
  if (value === null || value === false) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") {
    return Object.entries(value).every(([field, inner]) => blank(inner, field));
  }
  return false;
}

/**
 * FR-015 lets a rejection of a valid token record its code and the contact time even for a device
 * the server holds no record of yet, such as a newly paired one (SP-116). Such a record holds
 * nothing else: no lineage, counter or cursor, and no other field set.
 */
function holdsOnlyContact(record: DeviceRecordView): boolean {
  return blank(record.nonce) && blank(record.cursor) && blank(record.other);
}

function checkRejection(rejection: RejectionRecord): InvariantFinding[] {
  const { before, after } = rejection;
  const out = [
    ...compareRecord(rejection, "journal", "journal", before.journal, after.journal),
    ...compareRecord(rejection, "revisions", "revisions", before.revisions, after.revisions),
    ...compareRecord(rejection, "operations", "operations", before.operations, after.operations),
  ];
  for (const record of before.deviceRecords) {
    const later = after.deviceRecords.find((r) => r.device === record.device);
    if (later === undefined) {
      out.push(
        finding(
          "INV-8",
          "device-record",
          `the ${rejection.code} rejection of device ${rejection.device} removed the record of ${record.device}`,
        ),
      );
    } else {
      out.push(...compareDeviceRecord(rejection, record, later));
    }
  }
  for (const record of after.deviceRecords) {
    if (before.deviceRecords.some((r) => r.device === record.device)) continue;
    if (record.device === rejection.device && holdsOnlyContact(record)) continue;
    out.push(
      finding(
        "INV-8",
        "device-record",
        `the ${rejection.code} rejection of device ${rejection.device} added a record for ${record.device}`,
      ),
    );
  }
  return out;
}

/** INV-8, asserted at every rejection the ledger observed. */
export function checkInv8(
  _state: TrueState,
  ledger: GhostLedger,
  memo: Memo = NO_MEMO,
): InvariantFinding[] {
  return ledger.log.rejections.flatMap((rejection) => judgedRejection(rejection, memo));
}

/**
 * A logged rejection never changes, and its findings depend on nothing else, so with the kernel's
 * memo each is judged once and its findings are kept for as long as the record is. Without a memo
 * every rejection is judged again, with the same result.
 */
function judgedRejection(rejection: RejectionRecord, memo: Memo): InvariantFinding[] {
  return memo.row("INV-8/rejection", rejection, [], () => checkRejection(rejection));
}
