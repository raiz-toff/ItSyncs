/**
 * Owner actions in the write lane (machine-interface sections 4.1, 4.3 and 4.5, FR-011, FR-037,
 * FR-078, FR-132, FR-137, FR-139).
 *
 * - **Accept** a held delete reads the facts again and applies rows 1 to 3 of Table D at that
 *   moment. A delete that still clears them commits its delete revision and the hold becomes
 *   `accepted`. One that has gone stale, or whose file is unknown or already deleted, commits a
 *   conflict note naming the hold through `JournalEntry.holdId`, changes no file, and the hold
 *   becomes `accepted-stale` (data-model 5.5).
 * - **Restore** journals a `hold-resolved` entry and the hold becomes `restored`.
 * - **Decide later** changes nothing: a `pending` hold never times out.
 * - An action on a hold that is no longer `pending` changes nothing, so a repeat after a crash is
 *   safe.
 * - **Restore a file** from its timeline or the recycle bin adds a new revision under the current
 *   epoch, with the old revision's content and path. Committed entries are never rewritten and
 *   the epoch never changes (FR-011, FR-078). It names the revision the owner saw as the file's
 *   current one as its base, and Table E decides it on that base: a file changed since keeps its
 *   newer content and the restored content becomes a conflict copy in the same step (FR-038). When
 *   the newest version is chosen and its plain file is flagged missing, the plain file is put back
 *   with no new revision (FR-140, FR-141).
 * - **Use the disk version** enters a finding's recorded content into the FR-038 pipeline on the
 *   finding's `baseRevision`, and the same commit sets the record `applied`, so divergence becomes
 *   a conflict copy. "Every held finding" queues one lane input per finding.
 * - **Confirm restore** commits a never-used epoch with `evidenceAcceptPending` set, suspended
 *   tokens, the hold's evidence epochs recorded as earlier and the hold ended, then leaves the
 *   hold, so startup runs `accept-journal`, clears the flag and runs steps 2 to 5 (FR-077, FR-081,
 *   FR-083, FR-116).
 * - **Confirm device list** clears `devicesSuspendedSince` and assigns no epoch (FR-083).
 * - **Adopt a volume** runs the durable `adopt-volume` effect, then leaves the hold, so startup
 *   clears a durable `wrong-volume` hold and runs steps 2 to 5 (FR-077, FR-083, FR-131).
 */
import {
  type ContentHash,
  type HoldId,
  type OperationId,
  type RevisionId,
  toSafeCount,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import { decideConflictCopy } from "./decide/conflict-copy.js";
import type { LiveContent } from "./decide/create.js";
import { decideDelete } from "./decide/delete.js";
import { decideEdit } from "./decide/edit.js";
import { collides } from "./decide/paths.js";
import { CONTENT_UNAVAILABLE, isOpenRecord, unusableReason } from "./disk-findings.js";
import type { ActionRefusalReason, ActionResult, PlannedServerEffect } from "./effects.js";
import { follows, newFileId, newOperationId, newRevisionId } from "./journal/revisions.js";
import type { OwnerActionInput } from "./machine.js";
import {
  chooseCopyPath,
  conflictCopyDraft,
  copyCandidates,
  copyPathsQuery,
  type Draft,
  isOpFacts,
  MAX_COMMIT_ATTEMPTS,
  plainChange,
  unopenedVault,
  write,
} from "./operation-pipeline.js";
import { type Advance, alertEffect, answerInitiator, type StepContext } from "./pipeline.js";
import { isPlainFileResult, onPlainResult, type PlainRun, startPlainRun } from "./plain-files.js";
import type {
  BootFacts,
  CommitTransaction,
  DeleteHold,
  DiskFindingRecord,
  File,
  FindingId,
  OpFacts,
  OpFactsQuery,
  OwnerAlert,
  PendingPlainChange,
  Revision,
} from "./ports/index.js";
import {
  actionResultOf,
  advanceOrigin,
  exhaustedHold,
  isCommitReceipt,
  nextOrdinal,
  type OriginEnd,
  type OriginRun,
  type OriginStep,
  type PreparedCommit,
  prepareCommit,
  publishCommit,
  SERVER_REQUESTER,
  startOrigin,
} from "./server-origin.js";
import { epochChange, isReadableStartupResult, serverCommit } from "./startup.js";
import { HELD_OWNER_ACTIONS } from "./sync-hold.js";

/** The owner actions this module carries out. The rest are built by later tasks. */
export const BUILT_OWNER_ACTIONS = [
  "accept-hold",
  "restore-hold",
  "decide-later",
  "restore-file",
  "use-disk-version",
  "use-disk-version-all",
] as const;
export type BuiltOwnerAction = (typeof BUILT_OWNER_ACTIONS)[number];

export function isBuiltOwnerAction(action: string): action is BuiltOwnerAction {
  return (BUILT_OWNER_ACTIONS as readonly string[]).includes(action);
}

type OwnerStage = "read" | "copy-paths" | "commit" | "reason" | "published" | "plain" | "origin";

export interface OwnerJob {
  readonly job: "owner";
  readonly correlation: string;
  readonly action: BuiltOwnerAction;
  readonly vault: VaultId;
  readonly target: string;
  readonly stage: OwnerStage;
  /** Every read so far, oldest first. A failed commit precondition starts them again. */
  readonly facts: readonly OpFacts[];
  readonly attempts: number;
  readonly operationId: OperationId;
  readonly prepared: PreparedCommit | null;
  /** The answer once the commit lands. */
  readonly answer: ActionResult | null;
  readonly plain: PlainRun | null;
  readonly retry: boolean;
  readonly origin: OriginRun | null;
  /** The copy revision the 16 candidates were built from, and the free one chosen (FR-133). */
  readonly copyRevision: RevisionId | null;
  readonly copyPath: VaultPath | null | undefined;
  /** `restore-file`: the revision the owner saw as the file's current one (FR-038). */
  readonly base?: RevisionId | null;
  /** `restore-file`: the plain steps that put a missing plain file back, once decided (FR-141). */
  readonly putBack: readonly PendingPlainChange[] | null;
}

/** Starts an owner action that names a vault and a target. Decide later needs no effect. */
export function beginOwnerJob(
  input: OwnerActionInput,
  action: BuiltOwnerAction,
  ctx: StepContext,
): Advance<OwnerJob> {
  const { correlation } = input;
  const vault = input.action.vault;
  const target = input.action.target;
  if (action === "decide-later") {
    // The hold stays `pending`, with no time limit (Principle IV, SP-251).
    return {
      job: null,
      plan: [answerInitiator(correlation, { kind: "done", outcome: null, result: {} })],
    };
  }
  const needsTarget = action !== "use-disk-version-all";
  if (vault === null || (needsTarget && (target === null || target === ""))) {
    return refuse(correlation, "target-required");
  }
  const base = input.action.base ?? null;
  // A restore of one file names the revision the owner saw as its base, as a web or API change
  // does, and the core never fills it in from current facts (FR-038).
  if (action === "restore-file" && base === null) return refuse(correlation, "base-required");
  const job: OwnerJob = {
    job: "owner",
    correlation,
    action,
    vault,
    target: target ?? "",
    stage: "read",
    facts: [],
    attempts: 0,
    operationId: newOperationId(ctx.random),
    prepared: null,
    answer: null,
    plain: null,
    retry: false,
    origin: null,
    copyRevision: null,
    copyPath: undefined,
    putBack: null,
    ...(action === "restore-file" ? { base } : {}),
  };
  return act(job, ctx);
}

function refuse<Job = OwnerJob>(
  correlation: string,
  reason: ActionRefusalReason,
  detail?: string,
  plan: readonly PlannedServerEffect[] = [],
): Advance<Job> {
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

function query(job: OwnerJob, fields: Partial<OpFactsQuery>): OpFactsQuery {
  return {
    vault: job.vault,
    operationId: job.operationId,
    file: null,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
    ...fields,
  };
}

/** What a step of a decision asks for. */
type Next =
  | { readonly kind: "read"; readonly query: OpFactsQuery }
  | { readonly kind: "copy"; readonly query: OpFactsQuery; readonly revisionId: RevisionId }
  | { readonly kind: "commit"; readonly draft: Draft; readonly operationId: OperationId }
  /** A commit that records why a finding is unusable, then the refusal (FR-139). */
  | {
      readonly kind: "reason";
      readonly transaction: CommitTransaction;
      readonly answer: ActionResult;
    }
  | {
      readonly kind: "answer";
      readonly answer: ActionResult;
      readonly alerts?: readonly OwnerAlert[];
      readonly enqueue?: readonly OwnerActionInput[];
    }
  | { readonly kind: "origin"; readonly step: OriginStep }
  /** Plain steps that put a file back: those to commit, without an entry, and those to run. */
  | {
      readonly kind: "put-back";
      readonly file: File;
      readonly add: readonly PendingPlainChange[];
      readonly run: readonly PendingPlainChange[];
      readonly answer: ActionResult;
    };

const refused = (reason: ActionRefusalReason, detail?: string): Next => ({
  kind: "answer",
  answer: { kind: "refused", reason, ...(detail === undefined ? {} : { detail }) },
});

function revisionIn(job: OwnerJob, id: RevisionId | undefined): Revision | null {
  if (id === undefined) return null;
  for (const facts of [...job.facts].reverse()) {
    const found = facts.revisions.find((revision) => revision.revisionId === id);
    if (found !== undefined) return found;
  }
  return null;
}

function vaultOf(job: OwnerJob) {
  return job.facts[0]?.vault ?? unopenedVault(job.vault);
}

// Accept, Restore (FR-037, data-model 5.5).

function decideHold(job: OwnerJob, ctx: StepContext): Next {
  const [first, second, third] = job.facts;
  if (first === undefined)
    return { kind: "read", query: query(job, { holdIds: [job.target as HoldId] }) };
  const hold = first.holds.find((h) => h.holdId === job.target);
  if (hold === undefined) return refused("unknown-target");
  // An action on a hold already decided changes nothing (section 4.5).
  if (hold.state !== "pending") return refused("not-pending", hold.state);
  if (job.action === "restore-hold") return restoreHold(hold);
  if (second === undefined) {
    return { kind: "read", query: query(job, { file: hold.fileId, revisions: [hold.base] }) };
  }
  const file = second.file;
  if (file !== null && third === undefined) {
    return { kind: "read", query: query(job, { revisions: [file.latestRevision] }) };
  }
  return acceptHold(job, hold, file, ctx);
}

function restoreHold(hold: DeleteHold): Next {
  return {
    kind: "commit",
    operationId: hold.operationId,
    draft: {
      outcome: "committed",
      result: { file: hold.fileId, holdId: hold.holdId },
      entry: {
        kind: "hold-resolved",
        fileId: hold.fileId,
        revisions: [],
        members: [],
        plain: [],
        resultRevision: null,
        holdId: hold.holdId,
      },
      holds: [{ ...hold, state: "restored" }],
      expectFiles: [],
      storesContent: [],
    },
  };
}

/** The device that asked for a held delete. A delete the server itself held has none (section 2.6). */
function deviceOfHold(hold: DeleteHold): DeleteHold["deviceId"] | null {
  return hold.deviceId === SERVER_REQUESTER ? null : hold.deviceId;
}

/** Rows 1 to 3 of Table D at the moment of the decision (FR-037). */
function acceptHold(job: OwnerJob, hold: DeleteHold, file: File | null, ctx: StepContext): Next {
  const base = revisionIn(job, hold.base);
  const latest = revisionIn(job, file?.latestRevision);
  const decision = decideDelete({ file, base, latest, guard: { kind: "apply" } });
  const expect = file === null ? [] : [{ file: file.fileId, latestRevision: file.latestRevision }];
  if (decision.outcome !== "committed" || file === null || latest === null) {
    // Stale, unknown or already deleted: a conflict note naming the hold, and no file changes.
    return {
      kind: "commit",
      operationId: hold.operationId,
      draft: {
        outcome: "delete-stale",
        result: {
          file: hold.fileId,
          holdId: hold.holdId,
          ...(latest === null ? {} : { revision: latest.revisionId }),
          ...(file === null ? {} : { currentPath: file.path }),
        },
        entry: {
          kind: "conflict-note",
          fileId: hold.fileId,
          revisions: [],
          members: [],
          plain: [],
          resultRevision: null,
          holdId: hold.holdId,
          device: deviceOfHold(hold),
        },
        holds: [{ ...hold, state: "accepted-stale" }],
        expectFiles: expect,
        storesContent: [],
      },
    };
  }
  return {
    kind: "commit",
    operationId: hold.operationId,
    draft: {
      outcome: "committed",
      result: { file: file.fileId, currentPath: file.path, holdId: hold.holdId },
      entry: {
        kind: "delete",
        fileId: null,
        revisions: [
          {
            vault: job.vault,
            before: file,
            latest,
            revisionId: newRevisionId(ctx.random),
            fileId: file.fileId,
            path: file.path,
            canonicalKey: file.canonicalKey,
            contentHash: latest.contentHash,
            size: latest.size,
            state: "deleted",
            changes: ["content"],
            // The delete the device sent, applied now. A delete the server itself held came from
            // the web UI or the API, which the hold does not tell apart.
            origin: hold.deviceId === SERVER_REQUESTER ? "web" : "device",
            operationId: hold.operationId,
            base: hold.base,
          },
        ],
        members: [],
        plain: [plainChange(file.fileId, 0, "remove", file.path, null, null)],
        resultRevision: 0,
        device: deviceOfHold(hold),
      },
      holds: [{ ...hold, state: "accepted" }],
      expectFiles: expect,
      storesContent: [],
    },
  };
}

// Restore a file from its timeline or the recycle bin (FR-011, FR-078).

function decideRestoreFile(job: OwnerJob, ctx: StepContext): Next {
  const [first, second, third] = job.facts;
  const named = job.base ?? null;
  if (first === undefined) {
    const revisions = [job.target as RevisionId, ...(named === null ? [] : [named])];
    return { kind: "read", query: query(job, { revisions }) };
  }
  const chosen = first.revisions.find((r) => r.revisionId === job.target);
  if (chosen === undefined) return refused("unknown-target");
  if (second === undefined) {
    return {
      kind: "read",
      query: query(job, {
        file: chosen.fileId,
        hashes: [chosen.contentHash],
        paths: [chosen.path],
        canonicalKeys: [ctx.config.paths.canonicalKey(chosen.path)],
        copiesOf: chosen.fileId,
        // A missing plain file the restore may have to put back (`newestRestored`), in this read,
        // so a restore with none asks for nothing more.
        openFindings: true,
      }),
    };
  }
  const file = second.file;
  if (file === null) return refused("unknown-target");
  if (third === undefined) {
    return {
      kind: "read",
      query: query(job, {
        revisions: [
          file.latestRevision,
          file.latestContentRevision,
          file.latestPathRevision,
          ...(second.copies ?? []).map((copy) => copy.latestRevision),
        ],
      }),
    };
  }
  const latest = revisionIn(job, file.latestRevision);
  if (latest === null) return refused("unknown-target");
  // Table E with the revision the owner saw as the base, never the file's latest one (FR-038).
  const base = revisionIn(job, named ?? undefined);
  const decision = decideEdit({
    file,
    base,
    latest,
    latestContent: revisionIn(job, file.latestContentRevision),
    content: chosen.contentHash,
    liveFiles: second.liveFiles,
    paths: ctx.config.paths,
  });
  if (decision.outcome === "base-unknown" || base === null) {
    return { kind: "answer", answer: { kind: "done", outcome: "base-unknown", result: {} } };
  }
  if (!second.heldHashes.includes(chosen.contentHash)) return refused("content-unavailable");
  const size = second.heldSizes.find((s) => s.hash === chosen.contentHash)?.size ?? chosen.size;
  if (decision.outcome === "stale") {
    return staleRestore(job, ctx, { file, base, latest, chosen, size });
  }
  const free = !second.liveFiles.some(
    (other) =>
      other.fileId !== file.fileId &&
      other.state === "live" &&
      collides(ctx.config.paths, other.path, chosen.path),
  );
  // A path-changing revision after the base keeps the file's current path (section 4.7).
  const latestPath = revisionIn(job, file.latestPathRevision);
  const movedSince = latestPath !== null && follows(latestPath, base);
  const build = (path: VaultPath, revisionId: RevisionId | null): Next => {
    const deleted = latest.state === "deleted";
    const changes: ("content" | "path")[] = [];
    if (deleted || latest.contentHash !== chosen.contentHash) changes.push("content");
    if (path !== latest.path) changes.push("path");
    if (changes.length === 0) return newestRestored(job, file, latest);
    const plain =
      !deleted && path !== latest.path
        ? plainChange(file.fileId, 0, "move", latest.path, path, chosen.contentHash)
        : write(file.fileId, path, chosen.contentHash);
    return {
      kind: "commit",
      operationId: job.operationId,
      draft: {
        outcome: deleted ? "revived" : "committed",
        result: { file: file.fileId, currentPath: path, contentHash: chosen.contentHash },
        entry: {
          kind: "restore",
          fileId: null,
          revisions: [
            {
              vault: job.vault,
              before: file,
              latest,
              revisionId: revisionId ?? newRevisionId(ctx.random),
              fileId: file.fileId,
              path,
              canonicalKey: ctx.config.paths.canonicalKey(path),
              contentHash: chosen.contentHash,
              size,
              state: "live",
              changes,
              origin: "restore",
              operationId: job.operationId,
              // The revision the owner saw, which Table E decided this restore against.
              base: base.revisionId,
            },
          ],
          members: [],
          plain: [plain],
          resultRevision: 0,
        },
        holds: [],
        expectFiles: [{ file: file.fileId, latestRevision: file.latestRevision }],
        storesContent: [chosen.contentHash],
      },
    };
  };
  if (latest.state === "live") return build(free && !movedSince ? chosen.path : latest.path, null);
  if (free) return build(chosen.path, null);
  // A deleted file whose path is now taken comes back at a conflict-copy path (FR-133).
  if (job.copyPath === undefined) {
    const revisionId = newRevisionId(ctx.random);
    const candidates = copyCandidates(ctx, chosen.path, revisionId);
    return {
      kind: "copy",
      query: copyPathsQuery(ctx, job.vault, job.operationId, candidates),
      revisionId,
    };
  }
  if (job.copyPath === null) return copyPathsExhausted(job, file, chosen.path);
  return build(job.copyPath, job.copyRevision);
}

/**
 * A restore that leaves the file's newest version as it is. Nothing changes in the journal, so it
 * is `already-present` and adds no revision (Table E row 3). When an open `missing` finding says
 * the server's plain file has gone, the owner's restore also puts that file back: one change that
 * writes the newest content to the file's path, with no entry of its own, as a restored old copy is
 * put back (FR-140, data-model 2.14). A path that already has an unapplied change gets no second
 * one, and the waiting one is tried now.
 *
 * The finding stays open until the step applies, and ends in that same atomic step (FR-141): only
 * an open `missing` finding lets a step write where the journal's file has gone, and it lets the
 * step write only while the path is absent, so what stands there by then is never replaced.
 */
function newestRestored(job: OwnerJob, file: File, latest: Revision): Next {
  const answer: ActionResult = {
    kind: "done",
    outcome: "already-present",
    result: {
      revision: latest.revisionId,
      file: file.fileId,
      contentHash: latest.contentHash,
      currentPath: latest.path,
    },
  };
  const [, found, , steps] = job.facts;
  const ofFile = (found?.findings ?? []).filter(
    (record) => isOpenRecord(record) && record.fileId === file.fileId,
  );
  if (!ofFile.some((record) => record.category === "missing" && record.path === latest.path)) {
    return { kind: "answer", answer };
  }
  if (steps === undefined) {
    // A change of this file at another path may have taken an ordinal at this sequence.
    const plainAt = [...new Set([latest.path, ...ofFile.map((record) => record.path)])];
    return { kind: "read", query: query(job, { plainAt }) };
  }
  const known = steps.plainChanges ?? [];
  const unapplied = known.filter(
    (change) =>
      change.state === "pending" &&
      (change.toPath === latest.path || change.fromPath === latest.path),
  );
  if (unapplied.length > 0) return { kind: "put-back", file, add: [], run: unapplied, answer };
  const seq = vaultOf(job).head;
  const change: PendingPlainChange = {
    ...write(file.fileId, latest.path, latest.contentHash),
    ordinal: toSafeCount(nextOrdinal(known, seq, file.fileId)),
    vaultId: job.vault,
    seq,
    state: "pending",
    preservedDiskHashes: [],
  };
  return { kind: "put-back", file, add: [change], run: [change], answer };
}

function copyPathsExhausted(job: OwnerJob, file: File, path: VaultPath): Next {
  return {
    kind: "answer",
    answer: { kind: "refused", reason: "copy-path-exhausted" },
    alerts: [{ kind: "conflict-copy-paths-exhausted", vault: job.vault, file: file.fileId, path }],
  };
}

/** The facts a stale restore is decided on. */
interface StaleRestore {
  readonly file: File;
  readonly base: Revision;
  readonly latest: Revision;
  readonly chosen: Revision;
  readonly size: Revision["size"];
}

/**
 * Table E row 5 for a restore: the file's content changed after the revision the owner saw, so the
 * newer content stays and the restored content is committed as a conflict copy in the same step,
 * through the conflict-copy decision (FR-030, FR-038). An owner action commits no operation record
 * (data-model 2.8).
 */
function staleRestore(job: OwnerJob, ctx: StepContext, facts: StaleRestore): Next {
  const { file, base, latest, chosen, size } = facts;
  const second = job.facts[1] as OpFacts;
  const copies: LiveContent[] = (second.copies ?? []).flatMap((copy) => {
    const current = revisionIn(job, copy.latestRevision);
    return current === null ? [] : [{ file: copy, contentHash: current.contentHash }];
  });
  const decision = decideConflictCopy({ file, base, latest, content: chosen.contentHash, copies });
  switch (decision.outcome) {
    case "base-unknown":
      return { kind: "answer", answer: { kind: "done", outcome: "base-unknown", result: {} } };
    case "already-present": {
      const result =
        decision.row === 2
          ? {
              revision: decision.current.revisionId,
              file: file.fileId,
              contentHash: chosen.contentHash,
              currentPath: decision.current.path,
            }
          : {
              copy: {
                file: decision.copy.fileId,
                path: decision.copy.path,
                revision: decision.copy.latestRevision,
              },
              contentHash: chosen.contentHash,
              currentPath: decision.copy.path,
            };
      return { kind: "answer", answer: { kind: "done", outcome: "already-present", result } };
    }
    case "conflict-copy":
      break;
    default:
      return decision satisfies never;
  }
  const original = decision.original.path;
  if (job.copyPath === undefined) {
    const revisionId = newRevisionId(ctx.random);
    const candidates = copyCandidates(ctx, original, revisionId);
    return {
      kind: "copy",
      query: copyPathsQuery(ctx, job.vault, job.operationId, candidates),
      revisionId,
    };
  }
  if (job.copyPath === null) return copyPathsExhausted(job, file, original);
  return {
    kind: "commit",
    operationId: job.operationId,
    draft: conflictCopyDraft({
      vault: job.vault,
      operationId: job.operationId,
      origin: "restore",
      paths: ctx.config.paths,
      original: file,
      fileId: newFileId(ctx.random),
      revisionId: job.copyRevision as RevisionId,
      path: job.copyPath,
      contentHash: chosen.contentHash,
      size,
    }),
  };
}

// Use the disk version (FR-132, FR-137, FR-139).

/** The finding the action names, by finding ID, or the open finding at that path. */
function namedFinding(
  job: OwnerJob,
  records: readonly DiskFindingRecord[],
): DiskFindingRecord | null {
  const byId = records.find((r) => r.findingId === job.target);
  if (byId !== undefined) return byId;
  const atPath = records.filter((r) => r.path === job.target && isOpenRecord(r));
  return atPath.find((r) => r.state === "held") ?? atPath[0] ?? null;
}

function unavailable(
  job: OwnerJob,
  record: DiskFindingRecord,
  reason: string,
  refusal: ActionRefusalReason,
): Next {
  const answer: ActionResult = { kind: "refused", reason: refusal, detail: reason };
  if (record.unavailableReason === reason) return { kind: "answer", answer };
  return {
    kind: "reason",
    transaction: {
      vault: job.vault,
      expect: { head: vaultOf(job).head, files: [] },
      findings: [{ ...record, unavailableReason: reason }],
    },
    answer,
  };
}

function decideUseDisk(job: OwnerJob, ctx: StepContext): Next {
  const [first, second] = job.facts;
  if (first === undefined) {
    return {
      kind: "read",
      query: query(job, {
        openFindings: true,
        ...(job.action === "use-disk-version"
          ? { findingsAt: [job.target as VaultPath], findingIds: [job.target as FindingId] }
          : {}),
      }),
    };
  }
  const records = first.findings ?? [];
  if (job.action === "use-disk-version-all") {
    const held = records.filter((r) => r.state === "held");
    // One finding per lane input, each decided on the facts of its own turn.
    const enqueue: OwnerActionInput[] = held.map((record, index) => ({
      kind: "owner-action",
      correlation: `${job.correlation}/${index + 1}`,
      action: { action: "use-disk-version", vault: job.vault, target: record.findingId },
    }));
    return {
      kind: "answer",
      answer: { kind: "done", outcome: null, result: {} },
      enqueue,
    };
  }
  const record = namedFinding(job, records);
  if (record === null) return refused("unknown-target");
  if (!isOpenRecord(record)) return refused("finding-not-open", record.state);
  const reason = unusableReason(record.category);
  if (reason !== null) return unavailable(job, record, reason, "finding-unusable");
  const hash = record.contentHash;
  if (hash === null) return unavailable(job, record, CONTENT_UNAVAILABLE, "content-unavailable");
  if (second === undefined) return { kind: "read", query: query(job, { hashes: [hash] }) };
  if (!second.heldHashes.includes(hash)) {
    return unavailable(job, record, CONTENT_UNAVAILABLE, "content-unavailable");
  }
  const size = second.heldSizes.find((s) => s.hash === hash)?.size;
  return {
    kind: "origin",
    step: startOrigin(
      {
        vault: job.vault,
        origin: "server-disk",
        action: record.fileId === null ? "create" : "edit",
        path: record.path,
        file: record.fileId,
        base: record.baseRevision,
        content: { hash: hash as ContentHash, size: size ?? (0 as never), source: null },
        toPath: null,
        finding: record,
        epoch: ctx.epoch,
      },
      ctx,
    ),
  };
}

// Running a decision.

function decide(job: OwnerJob, ctx: StepContext): Next {
  switch (job.action) {
    case "accept-hold":
    case "restore-hold":
      return decideHold(job, ctx);
    case "restore-file":
      return decideRestoreFile(job, ctx);
    case "use-disk-version":
    case "use-disk-version-all":
      return decideUseDisk(job, ctx);
    case "decide-later":
      return { kind: "answer", answer: { kind: "done", outcome: null, result: {} } };
    default:
      return job.action satisfies never;
  }
}

function act(job: OwnerJob, ctx: StepContext): Advance<OwnerJob> {
  const next = decide(job, ctx);
  switch (next.kind) {
    case "read":
      return {
        job: { ...job, stage: "read" },
        plan: [{ kind: "read-op-facts", query: next.query }],
      };
    case "copy":
      return {
        job: { ...job, stage: "copy-paths", copyRevision: next.revisionId },
        plan: [{ kind: "read-op-facts", query: next.query }],
      };
    case "answer":
      return {
        job: null,
        plan: [
          ...(next.alerts ?? []).map(alertEffect),
          answerInitiator(job.correlation, next.answer),
        ],
        ...(next.enqueue === undefined || next.enqueue.length === 0
          ? {}
          : { enqueue: next.enqueue }),
      };
    case "reason":
      return {
        job: { ...job, stage: "reason", answer: next.answer },
        plan: [{ kind: "commit", transaction: next.transaction }],
      };
    case "origin":
      return fromOrigin({ ...job, stage: "origin" }, next.step);
    case "put-back": {
      const planned: OwnerJob = { ...job, answer: next.answer, putBack: next.run };
      if (next.add.length === 0) return putBack(planned);
      // A change to a file's plain path, so the commit expects that file (simulation-kernel K12).
      const { fileId, latestRevision } = next.file;
      const transaction: CommitTransaction = {
        vault: job.vault,
        expect: { head: vaultOf(job).head, files: [{ file: fileId, latestRevision }] },
        pendingPlain: next.add,
      };
      return { job: { ...planned, stage: "commit" }, plan: [{ kind: "commit", transaction }] };
    }
    case "commit": {
      const prepared = prepareCommit(next.draft, vaultOf(job), next.operationId, ctx.epoch, ctx);
      if (prepared === "not-representable") return refuse(job.correlation, "not-representable");
      if (prepared === "exhausted") {
        const facts = job.facts[0];
        if (facts === undefined) {
          return refuse(job.correlation, "sequence-exhausted", undefined, [
            alertEffect({ kind: "sequence-exhausted", vault: job.vault }),
          ]);
        }
        // Rule N6, as for a device's push: the hold is committed and the machine enters it.
        return {
          ...refuse(
            job.correlation,
            "sequence-exhausted",
            undefined,
            exhaustedHold(vaultOf(job), facts.meta, ctx),
          ),
          hold: "sequence-exhausted",
        };
      }
      const answer: ActionResult = {
        kind: "done",
        outcome: prepared.outcome,
        result: prepared.result,
      };
      return {
        job: { ...job, stage: "commit", prepared, answer },
        plan: [{ kind: "commit", transaction: prepared.transaction }],
      };
    }
    default:
      return next satisfies never;
  }
}

function fromOrigin(job: OwnerJob, step: OriginStep): Advance<OwnerJob> {
  const retry = job.retry || step.retry === true;
  if (step.run !== null) return { job: { ...job, origin: step.run, retry }, plan: step.plan };
  const end = step.end as OriginEnd;
  return {
    job: null,
    plan: [...step.plan, answerInitiator(job.correlation, actionResultOf(end))],
    ...(retry ? { retryPlainFiles: true } : {}),
    ...(step.hold === undefined ? {} : { hold: step.hold }),
  };
}

function finish(job: OwnerJob, plan: readonly PlannedServerEffect[] = []): Advance<OwnerJob> {
  return {
    job: null,
    plan: [...plan, answerInitiator(job.correlation, job.answer as ActionResult)],
    ...(job.retry ? { retryPlainFiles: true } : {}),
  };
}

/** Applies the steps that put a missing plain file back (section 4.6). */
function putBack(job: OwnerJob): Advance<OwnerJob> {
  const started = startPlainRun(job.putBack ?? [], false);
  if (started === null) return finish(job);
  return { job: { ...job, stage: "plain", plain: started.run }, plan: started.plan };
}

export function advanceOwnerJob(
  job: OwnerJob,
  effect: string,
  value: unknown,
  ctx: StepContext,
): Advance<OwnerJob> {
  const stall: Advance<OwnerJob> = { job, plan: [] };
  switch (job.stage) {
    case "read":
      if (effect !== "read-op-facts" || !isOpFacts(value)) return stall;
      return act({ ...job, facts: [...job.facts, value.facts] }, ctx);
    case "copy-paths": {
      if (effect !== "read-op-facts" || !isOpFacts(value) || job.copyRevision === null)
        return stall;
      const chosen = job.facts[0]?.revisions.find((r) => r.revisionId === job.target);
      const path =
        chosen === undefined
          ? null
          : chooseCopyPath(ctx, chosen.path, job.copyRevision, value.facts);
      return act({ ...job, copyPath: path }, ctx);
    }
    case "reason":
      // The refusal stands whatever the commit returned: a lost reason is found again next time.
      if (effect !== "commit") return stall;
      return finish(job);
    case "origin":
      if (job.origin === null) return stall;
      return fromOrigin(job, advanceOrigin(job.origin, effect, value, ctx));
    case "commit": {
      if (effect !== "commit") return stall;
      if (value === "precondition-failed") {
        const attempts = job.attempts + 1;
        if (attempts >= MAX_COMMIT_ATTEMPTS) {
          // FR-124: an owner action raises an alert after three failed rechecks.
          return refuse(job.correlation, "commit-recheck-exhausted", undefined, [
            alertEffect({ kind: "commit-recheck-exhausted", vault: job.vault, operationId: null }),
          ]);
        }
        return act(
          {
            ...job,
            attempts,
            facts: [],
            prepared: null,
            copyPath: undefined,
            copyRevision: null,
            putBack: null,
          },
          ctx,
        );
      }
      if (value === "content-gone") return refuse(job.correlation, "content-unavailable");
      if (!isCommitReceipt(value)) return stall;
      if (job.putBack !== null) return putBack(job);
      const published = publishCommit(job.prepared as PreparedCommit, ctx.epoch, ctx);
      if (published.plan.length === 0) return finish(job);
      if (published.plain === null)
        return { job: { ...job, stage: "published" }, plan: published.plan };
      return { job: { ...job, stage: "plain", plain: published.plain }, plan: published.plan };
    }
    case "published":
      return finish(job);
    case "plain": {
      if (effect !== "apply-plain-file" || job.plain === null || !isPlainFileResult(value)) {
        return stall;
      }
      const step = onPlainResult(job.plain, value);
      const retry = job.retry || step.retry;
      if (step.run !== null) return { job: { ...job, plain: step.run, retry }, plan: step.plan };
      return finish({ ...job, retry }, step.plan);
    }
    default:
      return job.stage satisfies never;
  }
}

// Confirm restore, adopt a volume and confirm device list (machine-interface section 4.3,
// FR-077, FR-081, FR-083, FR-116, FR-131).

/** The owner actions that end a hold or lift suspended tokens: the ones that run while held. */
export type HoldOwnerAction = "confirm-restore" | "adopt-volume" | "confirm-device-list";

export function isHoldOwnerAction(action: string): action is HoldOwnerAction {
  return HELD_OWNER_ACTIONS.some((known) => known === action);
}

export interface HoldActionJob {
  readonly job: "owner-hold";
  readonly correlation: string;
  /** Adopting a volume reads nothing, so it needs no job. */
  readonly action: Exclude<HoldOwnerAction, "adopt-volume">;
  /** `read` while `load-boot` runs, `commit` while the decision's commit runs. */
  readonly stage: "read" | "commit";
  /** Failed commit preconditions so far. */
  readonly attempts: number;
  /** The vault whose transaction carries the commit, for the alert after three failures. */
  readonly vault: VaultId | null;
}

const DONE: ActionResult = { kind: "done", outcome: null, result: {} };

/** Ends a hold that is not in force: refused, and nothing changes. */
function notHeld<Job>(correlation: string, held: string | null): Advance<Job> {
  return refuse<Job>(correlation, "not-held", held ?? "none");
}

/**
 * Starts an action that ends a hold. Each reads the server's records through `load-boot`, which
 * names every epoch on record, so the new epoch is one never used (FR-077).
 */
export function beginHoldAction(
  input: OwnerActionInput,
  action: HoldOwnerAction,
  ctx: StepContext,
): Advance<HoldActionJob> {
  const { correlation } = input;
  if (action === "adopt-volume") return adoptVolume(correlation, ctx);
  if (action === "confirm-restore" && ctx.held !== "restore-suspected") {
    return notHeld(correlation, ctx.held);
  }
  return {
    job: { job: "owner-hold", correlation, action, stage: "read", attempts: 0, vault: null },
    plan: [{ kind: "load-boot" }],
  };
}

/**
 * Adopt a volume: the durable `adopt-volume` effect records the adoption before step 2 runs again,
 * so `startup-check` no longer reports the wrong volume, and then the hold is left. Startup runs
 * from `load-boot`: one commit clears a durable `wrong-volume` hold, and step 2 then decides the
 * evidence as at any start, so a journal behind it gets a new epoch and suspended tokens before
 * any request is accepted (FR-077, FR-083, FR-131). A crash after the effect finds the adoption
 * recorded at the next start, and a repeat records it again harmlessly.
 */
function adoptVolume(correlation: string, ctx: StepContext): Advance<HoldActionJob> {
  if (ctx.held !== "wrong-volume") return notHeld(correlation, ctx.held);
  return {
    job: null,
    plan: [{ kind: "adopt-volume" }, answerInitiator(correlation, DONE)],
    leaveHold: true,
  };
}

/**
 * Confirm restore: one commit assigns a never-used epoch with `evidenceAcceptPending` set,
 * suspends tokens issued earlier, records the hold's evidence epochs as earlier and ends the hold
 * (FR-077, FR-081, FR-083, FR-116). Leaving the hold then runs startup from `load-boot`, whose
 * step 2 sees the flag, runs `accept-journal` and commits the flag cleared, so the storage check
 * reports `ok` and a crash anywhere between them assigns no second epoch (FR-078).
 */
function confirmRestore(
  job: HoldActionJob,
  boot: BootFacts,
  ctx: StepContext,
): Advance<HoldActionJob> {
  const hold = boot.meta.syncHold;
  if (hold?.reason !== "restore-suspected") return notHeld(job.correlation, hold?.reason ?? null);
  const change = epochChange(
    boot,
    {
      cause: "restore-confirmed",
      restore: true,
      secretLost: boot.secretStatus === "replaced",
      evidence: hold.evidenceEpochs,
    },
    ctx,
  );
  const transaction = serverCommit(boot.vaults, {
    meta: { ...change.meta, syncHold: null },
    epochs: change.records,
  });
  if (transaction === null) return refuse(job.correlation, "not-committed", "no-vault");
  return {
    job: { ...job, stage: "commit", vault: transaction.vault },
    plan: [{ kind: "commit", transaction }],
  };
}

/**
 * Confirm device list: one commit clears `devicesSuspendedSince`, and no epoch is assigned, so a
 * token issued earlier now reaches the epoch check and its device recovers through a cold-start
 * reconcile (FR-083, SP-159). With no suspension in force nothing is committed.
 */
function confirmDeviceList(job: HoldActionJob, boot: BootFacts): Advance<HoldActionJob> {
  if (boot.meta.devicesSuspendedSince === null) {
    return { job: null, plan: [answerInitiator(job.correlation, DONE)] };
  }
  const transaction = serverCommit(boot.vaults, {
    meta: { ...boot.meta, devicesSuspendedSince: null },
  });
  if (transaction === null) return refuse(job.correlation, "not-committed", "no-vault");
  return {
    job: { ...job, stage: "commit", vault: transaction.vault },
    plan: [{ kind: "commit", transaction }],
  };
}

function decideHoldAction(
  job: HoldActionJob,
  boot: BootFacts,
  ctx: StepContext,
): Advance<HoldActionJob> {
  switch (job.action) {
    case "confirm-restore":
      return confirmRestore(job, boot, ctx);
    case "confirm-device-list":
      return confirmDeviceList(job, boot);
    default:
      return job.action satisfies never;
  }
}

export function advanceHoldAction(
  job: HoldActionJob,
  effect: string,
  value: unknown,
  ctx: StepContext,
): Advance<HoldActionJob> {
  const stall: Advance<HoldActionJob> = { job, plan: [] };
  switch (job.stage) {
    case "read":
      if (effect !== "load-boot" || !isReadableStartupResult(effect, value)) return stall;
      return decideHoldAction(job, value as BootFacts, ctx);
    case "commit": {
      if (effect !== "commit") return stall;
      if (value === "precondition-failed") {
        const attempts = job.attempts + 1;
        if (attempts >= MAX_COMMIT_ATTEMPTS) {
          // FR-124: an owner action raises an alert after three failed rechecks.
          const alert =
            job.vault === null
              ? []
              : [
                  alertEffect({
                    kind: "commit-recheck-exhausted",
                    vault: job.vault,
                    operationId: null,
                  }),
                ];
          return refuse(job.correlation, "commit-recheck-exhausted", undefined, alert);
        }
        return { job: { ...job, stage: "read", attempts }, plan: [{ kind: "load-boot" }] };
      }
      if (!isCommitReceipt(value)) return stall;
      return {
        job: null,
        plan: [answerInitiator(job.correlation, DONE)],
        ...(job.action === "confirm-restore" ? { leaveHold: true } : {}),
      };
    }
    default:
      return job.stage satisfies never;
  }
}
