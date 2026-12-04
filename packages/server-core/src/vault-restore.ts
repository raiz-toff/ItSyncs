/**
 * Whole-vault restore and undo (machine-interface section 4.7, data-model 2.15, 2.16, 5.6a and 6,
 * FR-126 to FR-129).
 *
 * A restore or undo is a durable job, and only one runs per vault:
 *
 * ```text
 * owner action: read the vault's jobs and undo points
 *   restore: one commit writes the job and the undo point at the current head, with the head
 *            the owner saw when choosing (FR-126, FR-127)
 *   undo:    the undo point's position must still be in the current history, then one commit
 *            writes the job (FR-128)
 *   then the action is answered and the first file waits in the lane
 * each file (one lane input): read the running job, find the next file by file ID at the job's
 *   positions, read the file, decide by the section 4.7 rows, then one commit holds the file's
 *   revisions, if any, its `listed` entry and the new `nextFile`
 * finish: a commit marks the job finished
 * ```
 *
 * - Each file uses an operation ID derived from the job ID and file ID, and the conflict copy an
 *   undo makes uses a second one derived with the label `undo-copy` (data-model 2.16). A restore
 *   or undo is an owner action, so it commits no `OperationRecord` (data-model 2.8). A repeat after
 *   a crash adds nothing, because `nextFile` moves in the same commit as the file's revisions.
 * - A restore visits the files live at the restore position, at the undo point or at the head the
 *   owner saw, so the files it visits and its list depend only on those fixed positions (FR-127,
 *   SP-336). An undo visits
 *   the files live at the undo point, at the restore position or now, so a file created since the
 *   undo point is listed (FR-128, SP-321), except a conflict copy this undo made itself.
 * - A restore carries the head the owner saw when choosing it, and one that names none is refused.
 *   Each file is decided through Table E on its revision at that head, as a restore of one file is
 *   decided on the revision the owner saw: a file whose content changed after it keeps its newer
 *   content, and the restored content becomes a conflict copy in the same commit (FR-038, FR-126,
 *   owner decision V of 2026-11-23). The undo point is still written at the current head, so it
 *   captures every change committed between the owner's choice and the restore (FR-127).
 * - "After the base" for a restore is after the file's latest revision at the head the owner saw,
 *   so a revision follows it exactly when its sequence is above that head. For an undo the base
 *   is the revision the restore wrote, compared by `fileOrdinal` (data-model 2.5).
 * - Deleting an undo point is one commit that removes it, which ends its retention protection,
 *   and adds no journal entry (FR-129). The store protects every revision live at an undo point's
 *   position, and that position's record, for as long as the undo point exists.
 */
import {
  type ByteSize,
  base64UrlEncode,
  type ContentHash,
  type FileId,
  type HistoryCheck,
  type JournalPosition,
  type OperationId,
  operationIdFromBytes,
  type RevisionChange,
  type RevisionId,
  type Seq,
  sha256,
  toSeq,
  utf8Encode,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import { decideConflictCopy } from "./decide/conflict-copy.js";
import type { LiveContent } from "./decide/create.js";
import { decideEdit } from "./decide/edit.js";
import { collides } from "./decide/paths.js";
import type { ActionRefusalReason, ActionResult, PlannedServerEffect } from "./effects.js";
import { newFileId, newRevisionId, type RevisionInput } from "./journal/revisions.js";
import type { OwnerActionInput, VaultJobWork } from "./machine.js";
import {
  chooseCopyPath,
  conflictCopyDraft,
  copyCandidates,
  copyPathsQuery,
  type Draft,
  type EntryDraft,
  isOpFacts,
  MAX_COMMIT_ATTEMPTS,
  plainChange,
  write,
} from "./operation-pipeline.js";
import {
  type Advance,
  alertEffect,
  answerInitiator,
  position,
  type StepContext,
} from "./pipeline.js";
import { isPlainFileResult, onPlainResult, type PlainRun } from "./plain-files.js";
import type {
  CommitTransaction,
  File,
  ListedFile,
  OpFacts,
  OpFactsQuery,
  OwnerAlert,
  RestoreJobId,
  Revision,
  StateAtPage,
  UndoPoint,
  UndoPointId,
  Vault,
  VaultRestoreJob,
} from "./ports/index.js";
import {
  exhaustedHold,
  isCommitReceipt,
  type PreparedCommit,
  prepareCommit,
  publishCommit,
  SERVER_REQUESTER,
} from "./server-origin.js";

/** The owner actions this module carries out. */
export const VAULT_JOB_ACTIONS = [
  "restore-vault",
  "undo-vault-restore",
  "delete-undo-point",
] as const;
export type VaultJobAction = (typeof VAULT_JOB_ACTIONS)[number];

export function isVaultJobAction(action: string): action is VaultJobAction {
  return (VAULT_JOB_ACTIONS as readonly string[]).includes(action);
}

/** Why a file is listed for the owner (data-model 2.16 `listed`). */
export const LISTED_REASONS = {
  /** A restore keeps a file that was not live at the restore position (FR-126). */
  notLiveAtRestorePosition: "not-live-at-restore-position",
  /** An undo keeps a file that was not live at the undo point (FR-128). */
  notLiveAtUndoPoint: "not-live-at-undo-point",
  /** The content to return is no longer held, so the file keeps its content (FR-126). */
  contentNotHeld: "content-not-held",
  /** The earlier path is taken or was changed after the base, so the file keeps its path. */
  pathNotRestored: "path-not-restored",
  /** No conflict-copy path was free, so the file stays as it stands (FR-133). */
  copyPathExhausted: "copy-path-exhausted",
  /** The entry could not be encoded for every supported version, so the file stays. */
  notRepresentable: "not-representable",
} as const;

/** The domain labels of the derived operation IDs (data-model 2.16). */
export const JOB_FILE_LABEL = "obsidockd/vault-job-file";
export const UNDO_COPY_LABEL = "undo-copy";

function derivedOperationId(label: string, jobId: RestoreJobId, file: FileId): OperationId {
  const digest = sha256(utf8Encode(`${label}\u0000${jobId}\u0000${file}`));
  return operationIdFromBytes(digest.slice(0, 16));
}

/** The operation ID of one file of a job: the first 16 bytes of the SHA-256 of label, job and file. */
export function jobOperationId(jobId: RestoreJobId, file: FileId): OperationId {
  return derivedOperationId(JOB_FILE_LABEL, jobId, file);
}

/** The operation ID of the conflict copy an undo makes of one file (data-model 2.16). */
export function undoCopyOperationId(jobId: RestoreJobId, file: FileId): OperationId {
  return derivedOperationId(UNDO_COPY_LABEL, jobId, file);
}

/** A lane input that runs the next file of the vault's unfinished job (section 4.7). */
export function vaultJobWork(vault: VaultId): VaultJobWork {
  return { kind: "vault-job", vault };
}

function baseQuery(vault: VaultId, operationId: OperationId, fields: Partial<OpFactsQuery>) {
  return {
    vault,
    operationId,
    file: null,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
    ...fields,
  } satisfies OpFactsQuery;
}

/** No operation is being decided: the job reads facts under an ID no record has. */
const NO_OPERATION = "AAAAAAAAAAAAAAAAAAAAAA" as OperationId;

function readFacts(vault: VaultId, fields: Partial<OpFactsQuery>): PlannedServerEffect {
  return { kind: "read-op-facts", query: baseQuery(vault, NO_OPERATION, fields) };
}

function runningJob(facts: OpFacts): VaultRestoreJob | null {
  return (facts.restoreJobs ?? []).find((job) => job.state === "running") ?? null;
}

function refusal(
  correlation: string,
  reason: ActionRefusalReason,
  detail?: string,
  plan: readonly PlannedServerEffect[] = [],
): Advance<never> {
  return {
    job: null,
    plan: [
      ...plan,
      answerInitiator(correlation, {
        kind: "refused",
        reason,
        ...(detail === undefined ? {} : { detail }),
      }),
    ],
  };
}

function newId<Id extends string>(ctx: StepContext): Id {
  return base64UrlEncode(ctx.random(16)) as Id;
}

/** A position the server records for itself: signed for the vault with the server as audience. */
function serverPosition(
  ctx: StepContext,
  vault: VaultId,
  seq: Seq,
  check: HistoryCheck,
): JournalPosition {
  return position(ctx.config.cryptoPort, { vault, device: SERVER_REQUESTER as never }, ctx.epoch, {
    seq,
    check,
  });
}

// The owner actions: restore a vault, undo a restore, delete an undo point.

export interface VaultActionJob {
  readonly job: "vault-action";
  readonly correlation: string;
  readonly action: VaultJobAction;
  readonly vault: VaultId;
  readonly target: string;
  /** `restore-vault`: the head the owner saw when choosing the restore (FR-126). */
  readonly seen?: Seq | null;
  /** `read` for the jobs and undo points, `position` for an undo point's position, then `commit`. */
  readonly stage: "read" | "position" | "commit";
  readonly facts: OpFacts | null;
  readonly attempts: number;
  /** What follows the commit: the answer, alerts before it, and whether a file job starts. */
  readonly after: {
    readonly answer: ActionResult;
    readonly alerts: readonly OwnerAlert[];
    readonly startsJob: boolean;
  } | null;
}

const DONE: ActionResult = { kind: "done", outcome: null, result: {} };

/** The restore position the owner named: a decimal sequence. */
function restoreSeq(target: string): Seq | null {
  if (!/^(0|[1-9][0-9]{0,18})$/.test(target)) return null;
  try {
    return toSeq(BigInt(target));
  } catch {
    return null;
  }
}

/** The head the owner saw, as the action carries it: a sequence, never filled in from the facts. */
function seenHeadOf(head: unknown): Seq | null {
  if (typeof head !== "bigint") return null;
  try {
    return toSeq(head);
  } catch {
    return null;
  }
}

function firstRead(job: Pick<VaultActionJob, "action" | "vault" | "target">): PlannedServerEffect {
  const seq = job.action === "restore-vault" ? restoreSeq(job.target) : null;
  return readFacts(job.vault, { restoreJobs: true, ...(seq === null ? {} : { positions: [seq] }) });
}

export function beginVaultAction(
  input: OwnerActionInput,
  action: VaultJobAction,
): Advance<VaultActionJob> {
  const { correlation } = input;
  const vault = input.action.vault;
  const target = input.action.target;
  if (vault === null || target === null || target === "") {
    return refusal(correlation, "target-required");
  }
  if (action === "restore-vault" && restoreSeq(target) === null) {
    return refusal(correlation, "unknown-target", "restore-position");
  }
  // A restore names the head the owner saw when choosing it, as a restore of one file names its
  // base, and the core never fills it in from current facts (FR-126, decision V).
  const seen = action === "restore-vault" ? seenHeadOf(input.action.head) : null;
  if (action === "restore-vault" && seen === null) return refusal(correlation, "head-required");
  const job: VaultActionJob = {
    job: "vault-action",
    correlation,
    action,
    vault,
    target,
    ...(action === "restore-vault" ? { seen } : {}),
    stage: "read",
    facts: null,
    attempts: 0,
    after: null,
  };
  return { job, plan: [firstRead(job)] };
}

function quotaAlerts(facts: OpFacts, vault: VaultId): OwnerAlert[] {
  // Reaching a quota alerts the owner and never removes an undo point (FR-129). A job reuses
  // content the vault already holds, so it runs on.
  return facts.quotaReached ? [{ kind: "quota", vault }] : [];
}

function commitAction(
  job: VaultActionJob,
  transaction: CommitTransaction,
  after: NonNullable<VaultActionJob["after"]>,
): Advance<VaultActionJob> {
  return { job: { ...job, stage: "commit", after }, plan: [{ kind: "commit", transaction }] };
}

function startRestore(
  job: VaultActionJob,
  facts: OpFacts,
  floor: Seq,
  ctx: StepContext,
): Advance<VaultActionJob> {
  const vault = facts.vault;
  const seq = restoreSeq(job.target);
  const seen = job.seen ?? null;
  if (vault === null || seq === null) return refusal(job.correlation, "unknown-target");
  if (seen === null) return refusal(job.correlation, "head-required");
  if (runningJob(facts) !== null) return refusal(job.correlation, "job-running");
  if (seq > vault.head) return refusal(job.correlation, "unknown-target", "restore-position");
  // The head the owner saw is a position this vault has reached, and the restore position was
  // chosen from the history up to it.
  if (seen > vault.head || seq > seen) {
    return refusal(job.correlation, "unknown-target", "seen-head");
  }
  const record = (facts.positionRecords ?? []).find((r) => r.seq === seq) ?? null;
  // At or above the floor a missing record means the position is not in this history. Below it,
  // positions are not checked (FR-079), and content retention removed is listed file by file.
  if (record === null && seq >= floor) {
    return refusal(job.correlation, "not-in-history", "restore-position");
  }
  const jobId = newId<RestoreJobId>(ctx);
  const point: UndoPoint = {
    undoPointId: newId<UndoPointId>(ctx),
    vaultId: job.vault,
    position: serverPosition(ctx, job.vault, vault.head, vault.headCheck),
    // A position below the floor whose record is gone keeps its sequence; no check is compared.
    restorePosition: serverPosition(ctx, job.vault, seq, record?.check ?? vault.headCheck),
    seenHead: seen,
    restoreJobId: jobId,
    createdAt: ctx.nowMs,
  };
  const restore: VaultRestoreJob = {
    jobId,
    kind: "restore",
    vaultId: job.vault,
    undoPointId: point.undoPointId,
    nextFile: null,
    state: "running",
    listed: [],
  };
  // The job and the undo point, with its retention protection, in one flushed step (FR-127).
  return commitAction(
    job,
    {
      vault: job.vault,
      expect: { head: vault.head, files: [] },
      undoPoints: [point],
      jobs: [restore],
    },
    { answer: DONE, alerts: quotaAlerts(facts, job.vault), startsJob: true },
  );
}

function undoPointOf(job: VaultActionJob, facts: OpFacts): UndoPoint | null {
  return (facts.undoPoints ?? []).find((point) => point.undoPointId === job.target) ?? null;
}

function startUndo(job: VaultActionJob, facts: OpFacts): Advance<VaultActionJob> {
  const point = undoPointOf(job, facts);
  if (facts.vault === null || point === null) return refusal(job.correlation, "unknown-target");
  if (runningJob(facts) !== null) return refusal(job.correlation, "job-running");
  return {
    job: { ...job, stage: "position" },
    plan: [readFacts(job.vault, { positions: [point.position.seq] })],
  };
}

function undoFromPosition(
  job: VaultActionJob,
  positions: OpFacts,
  ctx: StepContext,
): Advance<VaultActionJob> {
  const facts = job.facts as OpFacts;
  const vault = facts.vault as Vault;
  const point = undoPointOf(job, facts) as UndoPoint;
  const record = (positions.positionRecords ?? []).find((r) => r.seq === point.position.seq);
  // An undo point keeps its position record until it is deleted, so a missing or different record
  // means a server restore replaced that history: refused, and the undo point stays (FR-128).
  if (record === undefined || record.check !== point.position.check) {
    return refusal(job.correlation, "not-in-history", point.undoPointId);
  }
  const undo: VaultRestoreJob = {
    jobId: newId<RestoreJobId>(ctx),
    kind: "undo",
    vaultId: job.vault,
    undoPointId: point.undoPointId,
    nextFile: null,
    state: "running",
    listed: [],
  };
  return commitAction(
    job,
    { vault: job.vault, expect: { head: vault.head, files: [] }, jobs: [undo] },
    { answer: DONE, alerts: quotaAlerts(positions, job.vault), startsJob: true },
  );
}

function deleteUndoPoint(job: VaultActionJob, facts: OpFacts): Advance<VaultActionJob> {
  const vault = facts.vault;
  const point = undoPointOf(job, facts);
  if (vault === null || point === null) return refusal(job.correlation, "unknown-target");
  const dependent = (facts.restoreJobs ?? []).find(
    (other) => other.state === "running" && other.undoPointId === point.undoPointId,
  );
  // Refused while an unfinished restore or undo depends on it, and nothing changes (FR-129).
  if (dependent !== undefined) {
    return refusal(job.correlation, "undo-point-in-use", dependent.jobId);
  }
  // Only the undo point goes, which ends its protection: no file, revision or entry changes.
  return commitAction(
    job,
    {
      vault: job.vault,
      expect: { head: vault.head, files: [] },
      removeUndoPoints: [point.undoPointId],
    },
    { answer: DONE, alerts: [], startsJob: false },
  );
}

export function advanceVaultAction(
  job: VaultActionJob,
  effect: string,
  value: unknown,
  ctx: StepContext,
): Advance<VaultActionJob> {
  const stall: Advance<VaultActionJob> = { job, plan: [] };
  switch (job.stage) {
    case "read": {
      if (effect !== "read-op-facts" || !isOpFacts(value)) return stall;
      const facts = value.facts;
      const floor = (value as unknown as { floor: Seq }).floor;
      const read = { ...job, facts };
      switch (job.action) {
        case "restore-vault":
          return startRestore(read, facts, floor, ctx);
        case "undo-vault-restore":
          return startUndo(read, facts);
        case "delete-undo-point":
          return deleteUndoPoint(read, facts);
        default:
          return job.action satisfies never;
      }
    }
    case "position":
      if (effect !== "read-op-facts" || !isOpFacts(value)) return stall;
      return undoFromPosition(job, value.facts, ctx);
    case "commit": {
      if (effect !== "commit" || job.after === null) return stall;
      if (value === "precondition-failed") {
        const attempts = job.attempts + 1;
        if (attempts >= MAX_COMMIT_ATTEMPTS) {
          // FR-124: an owner action raises an alert after three failed rechecks.
          return refusal(job.correlation, "commit-recheck-exhausted", undefined, [
            alertEffect({ kind: "commit-recheck-exhausted", vault: job.vault, operationId: null }),
          ]);
        }
        const again: VaultActionJob = { ...job, stage: "read", facts: null, after: null, attempts };
        return { job: again, plan: [firstRead(again)] };
      }
      if (!isCommitReceipt(value)) return refusal(job.correlation, "not-committed", `${value}`);
      const { answer, alerts, startsJob } = job.after;
      return {
        job: null,
        plan: [...alerts.map(alertEffect), answerInitiator(job.correlation, answer)],
        ...(startsJob ? { enqueue: [vaultJobWork(job.vault)] } : {}),
      };
    }
    default:
      return job.stage satisfies never;
  }
}

// One file of a running job (one lane input).

type StepStage =
  | "jobs"
  | "at-target"
  | "at-base"
  | "at-seen"
  | "at-head"
  | "file"
  | "latest"
  | "copy-paths"
  | "commit"
  | "published"
  | "plain";

/** The first live file after `nextFile` at one position, with the revision it held there. */
type PageHead = { readonly file: File; readonly revision: Revision } | null;

export interface VaultStepJob {
  readonly job: "vault-step";
  readonly vault: VaultId;
  readonly stage: StepStage;
  readonly facts: OpFacts | null;
  readonly run: VaultRestoreJob | null;
  readonly point: UndoPoint | null;
  /** At the position the job returns files to: the restore position, or the undo point. */
  readonly atTarget: PageHead;
  /** At the other position: the undo point for a restore, the restore position for an undo. */
  readonly atBase: PageHead;
  /** At the head the owner saw when choosing a restore, which each file's base is read at. */
  readonly atSeen: PageHead;
  /** Now, for an undo. */
  readonly atHead: PageHead;
  readonly fileId: FileId | null;
  readonly first: OpFacts | null;
  readonly second: OpFacts | null;
  /** The copy revision the 16 candidates were built from, and the free one, or null for none. */
  readonly copy: { readonly revisionId: RevisionId; readonly path: VaultPath | null } | null;
  /** The copy revision and original path whose candidates are being read. */
  readonly copyAsk: { readonly revisionId: RevisionId; readonly original: VaultPath } | null;
  readonly attempts: number;
  /** The commit in flight, with the job record it writes. */
  readonly pending: {
    readonly prepared: PreparedCommit | null;
    readonly record: VaultRestoreJob;
    readonly finishes: boolean;
  } | null;
  readonly plain: PlainRun | null;
  readonly retry: boolean;
}

function freshStep(vault: VaultId, attempts = 0): VaultStepJob {
  return {
    job: "vault-step",
    vault,
    stage: "jobs",
    facts: null,
    run: null,
    point: null,
    atTarget: null,
    atBase: null,
    atSeen: null,
    atHead: null,
    fileId: null,
    first: null,
    second: null,
    copy: null,
    copyAsk: null,
    attempts,
    pending: null,
    plain: null,
    retry: false,
  };
}

export function beginVaultStep(work: VaultJobWork): Advance<VaultStepJob> {
  const job = freshStep(work.vault);
  return { job, plan: [readFacts(work.vault, { restoreJobs: true })] };
}

function targetSeq(point: UndoPoint, run: VaultRestoreJob): Seq {
  return run.kind === "restore" ? point.restorePosition.seq : point.position.seq;
}

function baseSeq(point: UndoPoint, run: VaultRestoreJob): Seq {
  return run.kind === "restore" ? point.position.seq : point.restorePosition.seq;
}

/** The head the owner saw when choosing the restore. An undo point with none uses its position. */
function seenSeq(point: UndoPoint): Seq {
  return point.seenHead ?? point.position.seq;
}

function stateAt(job: VaultStepJob, seq: Seq): PlannedServerEffect {
  return {
    kind: "read-state-at",
    query: {
      vault: job.vault,
      position: seq,
      pageToken: (job.run as VaultRestoreJob).nextFile,
      pageSize: 1 as never,
    },
  };
}

function pageHead(value: unknown): PageHead | undefined {
  const page = value as Partial<StateAtPage> | null;
  if (page === null || typeof page !== "object" || !Array.isArray(page.files)) return undefined;
  return page.files[0] ?? null;
}

/** The job record after this file, and its commit, with the file's revisions when it has any. */
function commitFile(
  job: VaultStepJob,
  ctx: StepContext,
  draft: Draft | null,
  listed: readonly string[],
  operationId: OperationId,
): Advance<VaultStepJob> {
  const run = job.run as VaultRestoreJob;
  const file = job.fileId as FileId;
  const record: VaultRestoreJob = {
    ...run,
    nextFile: file,
    listed: [...run.listed, ...listed.map((reason): ListedFile => ({ fileId: file, reason }))],
  };
  const vault = (job.facts as OpFacts).vault as Vault;
  if (draft === null) {
    return {
      job: { ...job, stage: "commit", pending: { prepared: null, record, finishes: false } },
      plan: [
        {
          kind: "commit",
          transaction: {
            vault: job.vault,
            expect: { head: vault.head, files: [] },
            jobs: [record],
          },
        },
      ],
    };
  }
  const prepared = prepareCommit(draft, vault, operationId, ctx.epoch, ctx, { jobs: [record] });
  if (prepared === "not-representable") {
    return commitFile(job, ctx, null, [LISTED_REASONS.notRepresentable], operationId);
  }
  if (prepared === "exhausted") {
    // Rule N6: the hold is committed and the machine enters it. The job resumes when it ends.
    return {
      job: null,
      plan: exhaustedHold(vault, (job.facts as OpFacts).meta, ctx),
      hold: "sequence-exhausted",
    };
  }
  return {
    job: { ...job, stage: "commit", pending: { prepared, record, finishes: false } },
    plan: [{ kind: "commit", transaction: prepared.transaction }],
  };
}

function finishJob(job: VaultStepJob): Advance<VaultStepJob> {
  const run = job.run as VaultRestoreJob;
  const vault = (job.facts as OpFacts).vault as Vault;
  const record: VaultRestoreJob = { ...run, state: "finished" };
  // The list is already durable: this commit only marks the job finished.
  return {
    job: { ...job, stage: "commit", pending: { prepared: null, record, finishes: true } },
    plan: [
      {
        kind: "commit",
        transaction: { vault: job.vault, expect: { head: vault.head, files: [] }, jobs: [record] },
      },
    ],
  };
}

/** The next file by file ID among the positions the job visits, or null when none is left. */
function nextFileOf(job: VaultStepJob): FileId | null {
  let next: FileId | null = null;
  for (const head of [job.atTarget, job.atBase, job.atSeen, job.atHead]) {
    if (head === null) continue;
    if (next === null || head.file.fileId < next) next = head.file.fileId;
  }
  return next;
}

function revisionAt(head: PageHead, file: FileId): Revision | null {
  return head !== null && head.file.fileId === file ? head.revision : null;
}

function pickFile(job: VaultStepJob, ctx: StepContext): Advance<VaultStepJob> {
  const file = nextFileOf(job);
  if (file === null) return finishJob(job);
  const run = job.run as VaultRestoreJob;
  const point = job.point as UndoPoint;
  const target = revisionAt(job.atTarget, file);
  const hashes = target === null ? [] : [target.contentHash];
  const paths = target === null ? [] : [target.path];
  return {
    job: { ...job, stage: "file", fileId: file },
    plan: [
      readFacts(job.vault, {
        file,
        hashes,
        paths,
        canonicalKeys: paths.map((path) => ctx.config.paths.canonicalKey(path)),
        // An undo reads what the restore wrote. A restore reads the file's live conflict copies,
        // which the conflict-copy decision of a stale file needs (FR-030).
        ...(run.kind === "undo"
          ? { operationRevisions: [jobOperationId(point.restoreJobId, file)] }
          : { copiesOf: file }),
      }),
    ],
  };
}

function readLatest(job: VaultStepJob, ctx: StepContext): Advance<VaultStepJob> {
  const first = job.first as OpFacts;
  const file = first.file;
  if (file === null) return commitFile(job, ctx, null, [], NO_OPERATION);
  const run = job.run as VaultRestoreJob;
  const madeFrom = file.conflictCopyOf?.fileId;
  // A deleted file may come back at its last path, so what holds that path now is read too.
  const lastPath = file.state === "deleted" ? [file.path] : [];
  return {
    job: { ...job, stage: "latest" },
    plan: [
      readFacts(job.vault, {
        paths: lastPath,
        canonicalKeys: lastPath.map((path) => ctx.config.paths.canonicalKey(path)),
        revisions: [
          file.latestRevision,
          file.latestContentRevision,
          file.latestPathRevision,
          ...(first.copies ?? []).map((copy) => copy.latestRevision),
        ],
        ...(run.kind === "undo" && madeFrom !== undefined
          ? { operationRevisions: [undoCopyOperationId(run.jobId, madeFrom)] }
          : {}),
      }),
    ],
  };
}

/** What one file needs, once every read has returned. */
interface FileView {
  readonly file: File;
  readonly latest: Revision;
  readonly latestContent: Revision | null;
  readonly latestPath: Revision | null;
  readonly live: boolean;
  readonly operationId: OperationId;
}

function viewOf(job: VaultStepJob): FileView | null {
  const first = job.first as OpFacts;
  const second = job.second as OpFacts;
  const file = first.file;
  if (file === null) return null;
  const find = (id: RevisionId) => second.revisions.find((r) => r.revisionId === id) ?? null;
  const latest = find(file.latestRevision);
  if (latest === null) return null;
  return {
    file,
    latest,
    latestContent: find(file.latestContentRevision),
    latestPath: find(file.latestPathRevision),
    live: latest.state === "live" && file.state === "live",
    operationId: jobOperationId((job.run as VaultRestoreJob).jobId, file.fileId),
  };
}

/** What deciding one file asks for. */
type Decision =
  | {
      readonly kind: "commit";
      readonly draft: Draft | null;
      readonly listed: readonly string[];
      readonly alerts?: readonly OwnerAlert[];
    }
  | { readonly kind: "copy"; readonly original: VaultPath };

const listOnly = (...listed: string[]): Decision => ({ kind: "commit", draft: null, listed });

function heldSize(facts: OpFacts, hash: ContentHash, fallback: ByteSize): ByteSize {
  return facts.heldSizes.find((held) => held.hash === hash)?.size ?? fallback;
}

/** Whether another live file holds `path`, its canonical key, or an ancestor or descendant. */
function takenByOther(ctx: StepContext, facts: OpFacts, view: FileView, path: VaultPath): boolean {
  return facts.liveFiles.some(
    (other) =>
      other.fileId !== view.file.fileId &&
      other.state === "live" &&
      collides(ctx.config.paths, other.path, path),
  );
}

/**
 * The path a file returns to: the earlier path, unless another live file holds it or a
 * path-changing revision after the base changed it, when the file keeps its current path and is
 * listed (section 4.7).
 */
function pathFor(
  ctx: StepContext,
  facts: OpFacts,
  view: FileView,
  desired: VaultPath,
  changedAfterBase: boolean,
): { readonly path: VaultPath; readonly kept: boolean } {
  const current = view.latest.path;
  if (desired === current) return { path: current, kept: false };
  if (changedAfterBase || takenByOther(ctx, facts, view, desired)) {
    return { path: current, kept: true };
  }
  return { path: desired, kept: false };
}

/** The plain-file change that puts a revision's content at its path. */
function plainFor(view: FileView, path: VaultPath, hash: ContentHash) {
  if (view.live && path !== view.latest.path) {
    return plainChange(view.file.fileId, 0, "move", view.latest.path, path, hash);
  }
  return write(view.file.fileId, path, hash);
}

function revisionFor(
  job: VaultStepJob,
  ctx: StepContext,
  view: FileView,
  fields: { path: VaultPath; hash: ContentHash; size: ByteSize; base: RevisionId },
): { revision: Omit<RevisionInput, "seq">; changes: readonly RevisionChange[] } | null {
  const changes: RevisionChange[] = [];
  if (!view.live || fields.hash !== view.latest.contentHash) changes.push("content");
  if (fields.path !== view.latest.path) changes.push("path");
  // A revision that would change nothing is not written.
  if (changes.length === 0) return null;
  return {
    changes,
    revision: {
      vault: job.vault,
      before: view.file,
      latest: view.latest,
      revisionId: newRevisionId(ctx.random),
      fileId: view.file.fileId,
      path: fields.path,
      canonicalKey: ctx.config.paths.canonicalKey(fields.path),
      contentHash: fields.hash,
      size: fields.size,
      state: "live",
      changes,
      origin: "restore",
      operationId: view.operationId,
      base: fields.base,
    },
  };
}

function restoreEntry(
  revisions: readonly Omit<RevisionInput, "seq">[],
  plain: EntryDraft["plain"],
): EntryDraft {
  return {
    kind: "restore",
    fileId: null,
    revisions,
    members: [],
    plain,
    resultRevision: revisions.length - 1,
  };
}

/** One revision returning the file to `path` with `hash`, or nothing when it changes nothing. */
function singleRevision(
  job: VaultStepJob,
  ctx: StepContext,
  view: FileView,
  fields: { path: VaultPath; hash: ContentHash; size: ByteSize; base: RevisionId },
  listed: readonly string[],
): Decision {
  const built = revisionFor(job, ctx, view, fields);
  if (built === null) return { kind: "commit", draft: null, listed };
  return {
    kind: "commit",
    listed,
    draft: {
      outcome: view.live ? "committed" : "revived",
      result: { file: view.file.fileId, currentPath: fields.path, contentHash: fields.hash },
      entry: restoreEntry([built.revision], [plainFor(view, fields.path, fields.hash)]),
      holds: [],
      expectFiles: [{ file: view.file.fileId, latestRevision: view.file.latestRevision }],
      storesContent: [fields.hash],
    },
  };
}

/**
 * A deleted file comes back at its earlier path, at its last path when that is taken or changed
 * after the base, or at a conflict-copy path when both are taken (Table E row 2, FR-133).
 */
function revive(
  job: VaultStepJob,
  ctx: StepContext,
  view: FileView,
  target: Revision,
  changedAfterBase: boolean,
  base: RevisionId,
): Decision {
  const first = job.first as OpFacts;
  // The live files at the earlier path (first read) and at the last path (second read; seed 2053).
  const facts: OpFacts = {
    ...first,
    liveFiles: [...first.liveFiles, ...(job.second as OpFacts).liveFiles],
  };
  const chosen = pathFor(ctx, facts, view, target.path, changedAfterBase);
  const fields = {
    hash: target.contentHash,
    size: heldSize(facts, target.contentHash, target.size),
    base,
  };
  if (!takenByOther(ctx, facts, view, chosen.path)) {
    return singleRevision(
      job,
      ctx,
      view,
      { ...fields, path: chosen.path },
      chosen.kept ? [LISTED_REASONS.pathNotRestored] : [],
    );
  }
  if (job.copy === null) return { kind: "copy", original: target.path };
  if (job.copy.path === null) return copyExhausted(job, view, target.path);
  return singleRevision(job, ctx, view, { ...fields, path: job.copy.path }, [
    LISTED_REASONS.pathNotRestored,
  ]);
}

function copyExhausted(job: VaultStepJob, view: FileView, original: VaultPath): Decision {
  return {
    kind: "commit",
    draft: null,
    listed: [LISTED_REASONS.copyPathExhausted],
    alerts: [
      {
        kind: "conflict-copy-paths-exhausted",
        vault: job.vault,
        file: view.file.fileId,
        path: original,
      },
    ],
  };
}

/**
 * Table E row 5 for one file of a restore: its content changed after the head the owner saw, so
 * the newer content stays and the restored content is committed as a conflict copy in the same
 * step, through the conflict-copy decision, as for a restore of one file (FR-030, FR-038). A live
 * copy of the file that already holds the restored content is enough, and nothing is added.
 */
function staleRestore(
  job: VaultStepJob,
  ctx: StepContext,
  view: FileView,
  base: Revision,
  target: Revision,
): Decision {
  const facts = job.first as OpFacts;
  const second = job.second as OpFacts;
  const copies: LiveContent[] = (facts.copies ?? []).flatMap((copy) => {
    const current = second.revisions.find((r) => r.revisionId === copy.latestRevision);
    return current === undefined ? [] : [{ file: copy, contentHash: current.contentHash }];
  });
  const decision = decideConflictCopy({
    file: view.file,
    base,
    latest: view.latest,
    content: target.contentHash,
    copies,
  });
  if (decision.outcome === "already-present") return listOnly();
  // The base is the file's own revision at a position, so `base-unknown` is never expected. Were
  // it decided, the restored content is still kept as a copy and the file keeps what it has.
  const original = view.latest.path;
  if (job.copy === null) return { kind: "copy", original };
  if (job.copy.path === null) return copyExhausted(job, view, original);
  return {
    kind: "commit",
    listed: [],
    draft: conflictCopyDraft({
      vault: job.vault,
      operationId: view.operationId,
      origin: "restore",
      paths: ctx.config.paths,
      original: view.file,
      fileId: newFileId(ctx.random),
      revisionId: job.copy.revisionId,
      path: job.copy.path,
      contentHash: target.contentHash,
      size: heldSize(facts, target.contentHash, target.size),
    }),
  };
}

/** The section 4.7 restore rows for one file (FR-126). */
function decideRestore(job: VaultStepJob, ctx: StepContext, view: FileView): Decision {
  const point = job.point as UndoPoint;
  const facts = job.first as OpFacts;
  const target = revisionAt(job.atTarget, view.file.fileId);
  const atUndo = revisionAt(job.atBase, view.file.fileId);
  // The file's revision at the head the owner saw when choosing the restore (decision V).
  const seen = revisionAt(job.atSeen, view.file.fileId);
  // That revision is the file's latest at that head, so a revision follows it exactly when its
  // sequence is above that head.
  const head = seenSeq(point);
  const after = (revision: Revision | null) => revision !== null && revision.seq > head;
  const base = seen?.revisionId ?? atUndo?.revisionId ?? view.latest.revisionId;
  if (target === null) {
    return view.live ? listOnly(LISTED_REASONS.notLiveAtRestorePosition) : listOnly();
  }
  if (
    view.live &&
    view.latest.contentHash === target.contentHash &&
    view.latest.path === target.path
  ) {
    return listOnly();
  }
  const pathChanged = after(view.latestPath);
  if (!facts.heldHashes.includes(target.contentHash)) {
    // A deleted file stays deleted. A live file keeps its content, and its path is restored by a
    // revision that changes only the path, when it can be.
    if (!view.live) return listOnly(LISTED_REASONS.contentNotHeld);
    const chosen = pathFor(ctx, facts, view, target.path, pathChanged);
    const listed = [
      LISTED_REASONS.contentNotHeld,
      ...(chosen.kept ? [LISTED_REASONS.pathNotRestored] : []),
    ];
    return singleRevision(
      job,
      ctx,
      view,
      { path: chosen.path, hash: view.latest.contentHash, size: view.latest.size, base },
      listed,
    );
  }
  // Table E with the revision the owner saw as the base, never the file's latest one and never
  // the undo point's (FR-038, decision V). A file that was not live at that head was deleted
  // after the restore position, so its restore-position revision stands as the base: whatever
  // made it live again changed its content after the owner looked.
  const tableBase = seen ?? target;
  const decision = decideEdit({
    file: view.file,
    base: tableBase,
    latest: view.latest,
    latestContent: view.latestContent,
    content: target.contentHash,
    liveFiles: facts.liveFiles,
    paths: ctx.config.paths,
  });
  switch (decision.outcome) {
    case "revived":
      return revive(job, ctx, view, target, pathChanged, base);
    case "stale":
    case "base-unknown":
      // The current edit stays and the restored content becomes a conflict copy.
      return staleRestore(job, ctx, view, tableBase, target);
    case "already-present":
    case "committed":
      break;
    default:
      return decision satisfies never;
  }
  const chosen = pathFor(ctx, facts, view, target.path, pathChanged);
  return singleRevision(
    job,
    ctx,
    view,
    {
      path: chosen.path,
      hash: target.contentHash,
      size: heldSize(facts, target.contentHash, target.size),
      base,
    },
    chosen.kept ? [LISTED_REASONS.pathNotRestored] : [],
  );
}

/** The section 4.7 undo rows for one file (FR-128). */
function decideUndo(job: VaultStepJob, ctx: StepContext, view: FileView): Decision {
  const run = job.run as VaultRestoreJob;
  const point = job.point as UndoPoint;
  const facts = job.first as OpFacts;
  const second = job.second as OpFacts;
  const id = view.file.fileId;
  const atUndo = revisionAt(job.atTarget, id);
  const atRestore = revisionAt(job.atBase, id);
  if (atUndo === null) {
    // A conflict copy this undo made is its own work, not a file to review.
    const madeFrom = view.file.conflictCopyOf?.fileId;
    const own =
      madeFrom !== undefined &&
      (second.operationRevisions ?? []).some(
        (r) => r.fileId === id && r.operationId === undoCopyOperationId(run.jobId, madeFrom),
      );
    return view.live && !own ? listOnly(LISTED_REASONS.notLiveAtUndoPoint) : listOnly();
  }
  const restoreOperation = jobOperationId(point.restoreJobId, id);
  const written = (facts.operationRevisions ?? [])
    .filter((r) => r.fileId === id && r.operationId === restoreOperation)
    .at(-1);
  // The restore did not change this file, so it keeps its current content and path.
  if (written === undefined) return listOnly();
  const pathChanged = view.latestPath !== null && view.latestPath.fileOrdinal > written.fileOrdinal;
  const base = view.latest.revisionId;
  const size = heldSize(facts, atUndo.contentHash, atUndo.size);
  if (!facts.heldHashes.includes(atUndo.contentHash)) {
    if (!view.live) return listOnly(LISTED_REASONS.contentNotHeld);
    const chosen = pathFor(ctx, facts, view, atUndo.path, pathChanged);
    return singleRevision(
      job,
      ctx,
      view,
      { path: chosen.path, hash: view.latest.contentHash, size: view.latest.size, base },
      [LISTED_REASONS.contentNotHeld, ...(chosen.kept ? [LISTED_REASONS.pathNotRestored] : [])],
    );
  }
  if (!view.live) return revive(job, ctx, view, atUndo, pathChanged, base);
  if (view.latest.contentHash === atUndo.contentHash && view.latest.path === atUndo.path) {
    return listOnly();
  }
  const chosen = pathFor(ctx, facts, view, atUndo.path, pathChanged);
  const listed = chosen.kept ? [LISTED_REASONS.pathNotRestored] : [];
  const current = view.latest.contentHash;
  if (current === atUndo.contentHash || current === atRestore?.contentHash) {
    return singleRevision(
      job,
      ctx,
      view,
      { path: chosen.path, hash: atUndo.contentHash, size, base },
      listed,
    );
  }
  // Content that matches neither is kept as a conflict copy in the same commit as the revision
  // that replaces it (FR-128, data-model 6).
  if (job.copy === null) return { kind: "copy", original: view.latest.path };
  if (job.copy.path === null) return copyExhausted(job, view, view.latest.path);
  const copyPath = job.copy.path;
  // The copy and the returning file never share a path.
  const path = collides(ctx.config.paths, copyPath, chosen.path) ? view.latest.path : chosen.path;
  const finalListed = path === chosen.path ? listed : [LISTED_REASONS.pathNotRestored];
  const built = revisionFor(job, ctx, view, { path, hash: atUndo.contentHash, size, base });
  if (built === null) return listOnly(...finalListed);
  const copy = conflictCopyDraft({
    vault: job.vault,
    operationId: undoCopyOperationId(run.jobId, id),
    origin: "restore",
    paths: ctx.config.paths,
    original: view.file,
    fileId: newFileId(ctx.random),
    revisionId: job.copy.revisionId,
    path: copyPath,
    contentHash: current,
    size: view.latest.size,
  });
  const copyEntry = copy.entry as EntryDraft;
  return {
    kind: "commit",
    listed: finalListed,
    draft: {
      outcome: "committed",
      result: {
        file: id,
        currentPath: path,
        contentHash: atUndo.contentHash,
        copy: copy.result.copy,
      },
      entry: restoreEntry(
        [...copyEntry.revisions, built.revision],
        [...copyEntry.plain, plainFor(view, path, atUndo.contentHash)],
      ),
      holds: [],
      expectFiles: copy.expectFiles,
      storesContent: [current, atUndo.contentHash],
    },
  };
}

function decideFile(job: VaultStepJob, ctx: StepContext): Advance<VaultStepJob> {
  const view = viewOf(job);
  if (view === null) return commitFile(job, ctx, null, [], NO_OPERATION);
  const decision =
    (job.run as VaultRestoreJob).kind === "restore"
      ? decideRestore(job, ctx, view)
      : decideUndo(job, ctx, view);
  if (decision.kind === "copy") {
    const revisionId = newRevisionId(ctx.random);
    const candidates = copyCandidates(ctx, decision.original, revisionId);
    return {
      job: { ...job, stage: "copy-paths", copyAsk: { revisionId, original: decision.original } },
      plan: [
        {
          kind: "read-op-facts",
          query: copyPathsQuery(ctx, job.vault, view.operationId, candidates),
        },
      ],
    };
  }
  const step = commitFile(job, ctx, decision.draft, decision.listed, view.operationId);
  const alerts = (decision.alerts ?? []).map(alertEffect);
  return alerts.length === 0 ? step : { ...step, plan: [...alerts, ...step.plan] };
}

function endStep(job: VaultStepJob, plan: readonly PlannedServerEffect[]): Advance<VaultStepJob> {
  const finishes = job.pending?.finishes === true;
  return {
    job: null,
    plan,
    // The next file waits behind every lane input already waiting (section 4.7).
    ...(finishes ? {} : { enqueue: [vaultJobWork(job.vault)] }),
    ...(job.retry ? { retryPlainFiles: true } : {}),
  };
}

export function advanceVaultStep(
  job: VaultStepJob,
  effect: string,
  value: unknown,
  ctx: StepContext,
): Advance<VaultStepJob> {
  const stall: Advance<VaultStepJob> = { job, plan: [] };
  switch (job.stage) {
    case "jobs": {
      if (effect !== "read-op-facts" || !isOpFacts(value)) return stall;
      const facts = value.facts;
      const run = runningJob(facts);
      if (facts.vault === null || run === null) return { job: null, plan: [] };
      const point = (facts.undoPoints ?? []).find((p) => p.undoPointId === run.undoPointId);
      const read = { ...job, facts, run, point: point ?? null };
      // Deleting an undo point a running job names is refused, so this is never expected.
      if (point === undefined) return finishJob(read);
      return { job: { ...read, stage: "at-target" }, plan: [stateAt(read, targetSeq(point, run))] };
    }
    case "at-target": {
      const head = effect === "read-state-at" ? pageHead(value) : undefined;
      if (head === undefined) return stall;
      const next = { ...job, atTarget: head, stage: "at-base" as const };
      const point = job.point as UndoPoint;
      return { job: next, plan: [stateAt(next, baseSeq(point, job.run as VaultRestoreJob))] };
    }
    case "at-base": {
      const head = effect === "read-state-at" ? pageHead(value) : undefined;
      if (head === undefined) return stall;
      const next = { ...job, atBase: head };
      if ((job.run as VaultRestoreJob).kind === "restore") {
        const point = job.point as UndoPoint;
        const seen = seenSeq(point);
        // Nothing was committed between the owner's choice and the undo point: one read serves.
        if (seen === point.position.seq) return pickFile({ ...next, atSeen: head }, ctx);
        return { job: { ...next, stage: "at-seen" }, plan: [stateAt(next, seen)] };
      }
      const now = ((job.facts as OpFacts).vault as Vault).head;
      return { job: { ...next, stage: "at-head" }, plan: [stateAt(next, now)] };
    }
    case "at-seen": {
      const head = effect === "read-state-at" ? pageHead(value) : undefined;
      if (head === undefined) return stall;
      return pickFile({ ...job, atSeen: head }, ctx);
    }
    case "at-head": {
      const head = effect === "read-state-at" ? pageHead(value) : undefined;
      if (head === undefined) return stall;
      return pickFile({ ...job, atHead: head }, ctx);
    }
    case "file":
      if (effect !== "read-op-facts" || !isOpFacts(value)) return stall;
      return readLatest({ ...job, first: value.facts }, ctx);
    case "latest":
      if (effect !== "read-op-facts" || !isOpFacts(value)) return stall;
      return decideFile({ ...job, second: value.facts }, ctx);
    case "copy-paths": {
      const ask = job.copyAsk;
      if (effect !== "read-op-facts" || !isOpFacts(value) || ask === null) return stall;
      const path = chooseCopyPath(ctx, ask.original, ask.revisionId, value.facts);
      return decideFile({ ...job, copy: { revisionId: ask.revisionId, path } }, ctx);
    }
    case "commit": {
      const pending = job.pending;
      if (effect !== "commit" || pending === null) return stall;
      if (value === "precondition-failed") {
        const attempts = job.attempts + 1;
        if (attempts >= MAX_COMMIT_ATTEMPTS) {
          // FR-124: alerted, and the job stays running, to resume at the next start.
          return {
            job: null,
            plan: [
              alertEffect({
                kind: "commit-recheck-exhausted",
                vault: job.vault,
                operationId: null,
              }),
            ],
          };
        }
        return {
          job: freshStep(job.vault, attempts),
          plan: [readFacts(job.vault, { restoreJobs: true })],
        };
      }
      if (value === "content-gone") {
        // Handled like the `content-not-held` row: the file keeps what it has, is listed, and the
        // job moves on, so it never retries the same file forever.
        return commitFile(job, ctx, null, [LISTED_REASONS.contentNotHeld], NO_OPERATION);
      }
      if (!isCommitReceipt(value)) return stall;
      if (pending.prepared === null) return endStep(job, []);
      const published = publishCommit(pending.prepared, ctx.epoch, ctx);
      if (published.plain === null) {
        return { job: { ...job, stage: "published" }, plan: published.plan };
      }
      return { job: { ...job, stage: "plain", plain: published.plain }, plan: published.plan };
    }
    case "published":
      return endStep(job, []);
    case "plain": {
      if (effect !== "apply-plain-file" || job.plain === null || !isPlainFileResult(value)) {
        return stall;
      }
      const step = onPlainResult(job.plain, value);
      const retry = job.retry || step.retry;
      if (step.run !== null) return { job: { ...job, plain: step.run, retry }, plan: step.plan };
      return endStep({ ...job, retry }, step.plan);
    }
    default:
      return job.stage satisfies never;
  }
}
