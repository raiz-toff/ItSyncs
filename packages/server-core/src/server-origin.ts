/**
 * Server-origin changes (machine-interface sections 4.1, 4.3 and 4.5, FR-038, FR-132, FR-133,
 * FR-137).
 *
 * A change from the disk watcher, the web UI or the API enters the decision tables a device
 * operation enters, under an operation ID the server generates:
 *
 * ```text
 * read-op-facts (the base's file when only a base was named, then the latest revisions)
 * decide with Table C, E, V or D (a stale edit decides the conflict copy, a delete asks the guard)
 * a conflict copy reads its 16 candidate paths at once
 * store-content when the vault does not hold the content yet
 * commit (entry, revisions, files, position, plain changes, preserved disk hashes, finding, expect)
 *   precondition-failed: read and decide again, and after 3 failures refuse and alert
 * record-evidence, a hint to every live-update connection, then apply-plain-file for each change
 * ```
 *
 * - A disk revision's base is `File.lastAppliedRevision`, the last revision written to the path.
 *   A web or API edit, move or delete names its own base, and the machine refuses one that names
 *   none. The core never fills a base in from current facts.
 * - A web or API change commits its operation record in the same step as its entry, or alone for
 *   an outcome with no entry, exactly as a device operation's (FR-022). A disk change commits none,
 *   because no operation kind describes a disk finding (owner decision, 2026-11-22).
 * - A stale edit is never dropped: the same step commits its content as a conflict copy.
 * - A commit that keeps content displaced from the disk, as a revision, a conflict copy, or an
 *   `already-present` decision naming an existing copy, adds that hash to `preservedDiskHashes`
 *   on every unapplied change of the path (FR-137).
 * - A disk-watcher change asks `consult-disk-guard` about a batch of one finding, and is otherwise
 *   decided exactly as startup step 5 decides its findings (see `DiskRun`). A file that disappears
 *   is recorded as a `missing` finding, never as a delete.
 */
import {
  type ByteSize,
  type ContentHash,
  type DeviceId,
  type EpochId,
  type FileId,
  type OperationId,
  type RevisionId,
  type Seq,
  type ServerTimeMs,
  sha256ContentHash,
  toByteSize,
  toSafeCount,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import { decideConflictCopy } from "./decide/conflict-copy.js";
import { decideCreate, type LiveContent } from "./decide/create.js";
import { decideDelete, type GuardAnswer } from "./decide/delete.js";
import { decideEdit } from "./decide/edit.js";
import { decideMove } from "./decide/move.js";
import {
  baseOfFinding,
  createsRevision,
  diskBatchId,
  fileOfFinding,
  hashOfFinding,
  isOpenRecord,
  newRecord,
  openRecordOf,
} from "./disk-findings.js";
import type { ActionRefusalReason, ActionResult, PlannedServerEffect } from "./effects.js";
import {
  newFileId,
  newOperationId,
  newRevisionId,
  type RevisionInput,
} from "./journal/revisions.js";
import type { ServerOriginChange } from "./machine.js";
import {
  buildEntryCommit,
  chooseCopyPath,
  conflictCopyDraft,
  copyCandidates,
  copyPathsQuery,
  type Draft,
  type EntryDraft,
  type Frozen,
  hintEffects,
  isGuardAnswer,
  isOpFacts,
  MAX_COMMIT_ATTEMPTS,
  plainChange,
  sameFrozen,
  unopenedVault,
  write,
} from "./operation-pipeline.js";
import { type Advance, alertEffect, answerInitiator, type StepContext } from "./pipeline.js";
import { isPlainFileResult, onPlainResult, type PlainRun, startPlainRun } from "./plain-files.js";
import type {
  CommitTransaction,
  ContentSource,
  DeleteRequest,
  DiskFinding,
  DiskFindingRecord,
  File,
  OperationRecord,
  OperationTarget,
  OpFacts,
  OpFactsQuery,
  OwnerAlert,
  PendingPlainChange,
  RecordedOutcome,
  Revision,
  ServerMeta,
  StoredResult,
  SyncHoldReason,
  Vault,
} from "./ports/index.js";
import { beginHold } from "./sync-hold.js";

// Committing a draft from any lane input that is not a device's push.

/** A commit ready to send, and what follows once it lands. */
export interface PreparedCommit {
  readonly transaction: CommitTransaction;
  readonly outcome: RecordedOutcome;
  readonly result: StoredResult;
  /** The vault after the commit's entry, or null when the commit adds no entry. */
  readonly vaultAfter: Vault | null;
  readonly plain: readonly PendingPlainChange[];
}

/**
 * Rule N6 for a lane input that is not a device's push: no sequence is assigned, the
 * `sequence-exhausted` hold is committed so that it survives a restart (FR-080), and the owner is
 * alerted. The machine enters the hold from the advance's `hold`.
 */
export function exhaustedHold(
  vault: Vault,
  meta: ServerMeta,
  ctx: StepContext,
): readonly PlannedServerEffect[] {
  return beginHold(vault, meta, "sequence-exhausted", ctx);
}

/**
 * Builds one commit from a draft: its entry at the next sequence when it has one, its holds, and
 * whatever else the lane input records in the same atomic step (FR-124, data-model section 6).
 *
 * With `frozen`, the commit also carries the operation record, built as a device operation's is:
 * decided at the vault's head when the draft adds no entry, else at the entry's sequence (FR-022).
 */
export function prepareCommit(
  draft: Draft,
  vault: Vault,
  operationId: OperationId,
  epoch: EpochId,
  ctx: StepContext,
  extra: Omit<Partial<CommitTransaction>, "vault" | "expect" | "operation"> = {},
  frozen: Frozen | null = null,
): PreparedCommit | "exhausted" | "not-representable" {
  const base: CommitTransaction = {
    vault: vault.vaultId,
    expect: { head: vault.head, files: draft.expectFiles },
    ...(draft.holds.length > 0 ? { holds: draft.holds } : {}),
    ...extra,
  };
  const operation = (result: StoredResult, decidedAtHead: Seq): { operation?: OperationRecord } =>
    frozen === null
      ? {}
      : {
          operation: {
            vaultId: vault.vaultId,
            operationId,
            ...frozen,
            outcome: draft.outcome,
            result,
            decidedAtHead,
          },
        };
  if (draft.entry === null) {
    return {
      transaction: { ...base, ...operation(draft.result, vault.head) },
      outcome: draft.outcome,
      result: draft.result,
      vaultAfter: null,
      plain: [],
    };
  }
  const built = buildEntryCommit(draft.entry, vault, operationId, epoch, ctx);
  if (typeof built === "string") return built;
  const { seq, check, named } = built;
  const result: StoredResult = {
    ...draft.result,
    ...(named === null || draft.result.revision !== undefined || draft.outcome === "conflict-copy"
      ? {}
      : { revision: named.revisionId }),
    position: { seq, check },
  };
  return {
    transaction: { ...base, ...built.parts, ...operation(result, seq) },
    outcome: draft.outcome,
    result,
    vaultAfter: built.vaultAfter,
    plain: built.plain,
  };
}

/** After a commit with an entry: evidence first, then hints (FR-102, FR-122), then the plain steps. */
export function publishCommit(
  prepared: PreparedCommit,
  epoch: EpochId,
  ctx: StepContext,
): { readonly plan: PlannedServerEffect[]; readonly plain: PlainRun | null } {
  const vault = prepared.vaultAfter;
  if (vault === null) return { plan: [], plain: null };
  const plan: PlannedServerEffect[] = [
    {
      kind: "record-evidence",
      served: {
        epoch,
        vaults: [{ vault: vault.vaultId, head: vault.head, headCheck: vault.headCheck }],
      },
    },
    ...hintEffects(ctx, vault.vaultId, epoch, vault.head),
  ];
  const run = startPlainRun(prepared.plain, false);
  if (run === null) return { plan, plain: null };
  return { plan: [...plan, ...run.plan], plain: run.run };
}

export function isCommitReceipt(value: unknown): boolean {
  return typeof value === "object" && value !== null;
}

// The FR-038 pipeline.

export type ChangeOrigin = "server-disk" | "web" | "api";

export interface OriginContent {
  readonly hash: ContentHash;
  readonly size: ByteSize;
  /**
   * Where `store-content` reads the bytes when the vault does not hold them. Null when the content
   * must already be held, as a disk finding's retained content must (FR-139).
   */
  readonly source: ContentSource | null;
}

/** One server-origin change, as the pipeline decides it. */
export interface OriginWork {
  readonly vault: VaultId;
  readonly origin: ChangeOrigin;
  readonly action: "create" | "edit" | "move" | "delete";
  /** Where a create puts the file, or the path the change was found or named at. */
  readonly path: VaultPath;
  /** The file, when the change knows it. Otherwise the base's file. */
  readonly file: FileId | null;
  /** The base the change names. A disk change names the last revision written to the path. */
  readonly base: RevisionId | null;
  readonly content: OriginContent | null;
  /** Where a move takes the file. */
  readonly toPath: VaultPath | null;
  /** The finding this change commits. The same commit sets it `applied` (FR-139). */
  readonly finding: DiskFindingRecord | null;
  /** The epoch whose chain the entry continues, given here because startup has no serving phase. */
  readonly epoch: EpochId;
}

/** How a change ended. */
export type OriginEnd =
  | {
      readonly kind: "done";
      readonly outcome: RecordedOutcome;
      readonly result: StoredResult;
      /** False when the decision committed nothing. */
      readonly committed: boolean;
      /** The vault's head after the commit, when the commit added an entry. */
      readonly vault: Vault | null;
    }
  | {
      readonly kind: "refused";
      readonly reason: ActionRefusalReason;
      readonly detail?: string;
    };

type OriginStage =
  | "facts-1"
  | "facts-file"
  | "facts-2"
  | "copy-paths"
  | "guard"
  | "store"
  | "commit"
  | "published"
  | "plain";

interface OriginGathered {
  readonly first: OpFacts | null;
  /** The base's file, read when the change named only a base. */
  readonly fileFacts: OpFacts | null;
  readonly second: OpFacts | null;
  readonly copy: { readonly revisionId: RevisionId; readonly path: VaultPath | null } | null;
  readonly guard: GuardAnswer | null;
}

const NOTHING: OriginGathered = {
  first: null,
  fileFacts: null,
  second: null,
  copy: null,
  guard: null,
};

export interface OriginRun {
  readonly work: OriginWork;
  readonly operationId: OperationId;
  readonly stage: OriginStage;
  readonly gathered: OriginGathered;
  readonly attempts: number;
  readonly pendingCopy: RevisionId | null;
  readonly prepared: PreparedCommit | null;
  readonly plain: PlainRun | null;
  readonly retry: boolean;
  /** Set once the commit landed, while its plain steps run. */
  readonly ended: OriginEnd | null;
}

/** One step of a run: the run while it continues, or how it ended. */
export interface OriginStep {
  readonly run: OriginRun | null;
  readonly plan: readonly PlannedServerEffect[];
  readonly end?: OriginEnd;
  /** A plain step failed or waited, so the retry timer must run (FR-027). */
  readonly retry?: boolean;
  /** The machine enters this sync hold (rule N6). */
  readonly hold?: SyncHoldReason;
}

/** Starts the pipeline for one change, under a server-generated operation ID (FR-038). */
export function startOrigin(work: OriginWork, ctx: StepContext): OriginStep {
  const run: OriginRun = {
    work,
    operationId: newOperationId(ctx.random),
    stage: "facts-1",
    gathered: NOTHING,
    attempts: 0,
    pendingCopy: null,
    prepared: null,
    plain: null,
    retry: false,
    ended: null,
  };
  return readFirst(run, ctx);
}

function emptyQuery(run: OriginRun): OpFactsQuery {
  return {
    vault: run.work.vault,
    operationId: run.operationId,
    file: null,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
  };
}

function readFirst(run: OriginRun, ctx: StepContext): OriginStep {
  const { work } = run;
  const paths = [work.path, ...(work.toPath === null ? [] : [work.toPath])];
  const query: OpFactsQuery = {
    ...emptyQuery(run),
    file: work.file,
    revisions: work.base === null ? [] : [work.base],
    paths,
    canonicalKeys: paths.map((path) => ctx.config.paths.canonicalKey(path)),
    hashes: work.content === null ? [] : [work.content.hash],
    ...(work.file === null ? {} : { copiesOf: work.file }),
  };
  return {
    run: { ...run, stage: "facts-1", gathered: NOTHING, pendingCopy: null, prepared: null },
    plan: [{ kind: "read-op-facts", query }],
  };
}

function revisionIn(run: OriginRun, id: RevisionId | undefined): Revision | null {
  if (id === undefined) return null;
  const { first, fileFacts, second } = run.gathered;
  for (const set of [second, fileFacts, first]) {
    const found = set?.revisions.find((revision) => revision.revisionId === id);
    if (found !== undefined) return found;
  }
  return null;
}

/** The facts that name the change's file: the base's file read, or the first read. */
function fileFactsOf(run: OriginRun): OpFacts {
  return run.gathered.fileFacts ?? (run.gathered.first as OpFacts);
}

/** The second read: the latest revisions of the file, of the live files found and of its copies. */
function secondQuery(run: OriginRun, ctx: StepContext): OpFactsQuery {
  const first = run.gathered.first as OpFacts;
  const facts = fileFactsOf(run);
  const file = facts.file;
  const revisions = [
    ...(file === null
      ? []
      : [file.latestRevision, file.latestContentRevision, file.latestPathRevision]),
    ...first.liveFiles.map((live) => live.latestRevision),
    ...(facts.copies ?? []).map((copy) => copy.latestRevision),
  ];
  const lastPath = file === null ? [] : [file.path];
  return {
    ...emptyQuery(run),
    revisions: [...new Set(revisions)],
    paths: lastPath,
    canonicalKeys: lastPath.map((path) => ctx.config.paths.canonicalKey(path)),
  };
}

type Next =
  | { readonly kind: "end"; readonly end: OriginEnd; readonly alerts: readonly OwnerAlert[] }
  | { readonly kind: "read"; readonly query: OpFactsQuery; readonly copyRevision: RevisionId }
  | { readonly kind: "guard"; readonly request: DeleteRequest }
  | { readonly kind: "draft"; readonly draft: Draft; readonly preserves: boolean };

function done(outcome: RecordedOutcome, result: StoredResult): Next {
  return {
    kind: "end",
    end: { kind: "done", outcome, result, committed: false, vault: null },
    alerts: [],
  };
}

function refused(
  reason: ActionRefusalReason,
  detail?: string,
  alerts: readonly OwnerAlert[] = [],
): Next {
  return {
    kind: "end",
    end: { kind: "refused", reason, ...(detail === undefined ? {} : { detail }) },
    alerts,
  };
}

/**
 * An outcome that adds no entry. A web or API change commits it as its operation record alone, as a
 * device operation's would be (FR-022). With a finding to use, `already-present` still commits the
 * finding as `applied`, and a refused outcome leaves it held. A disk change whose content already
 * lives as a copy preserves that hash for the path (FR-137).
 */
function noEntry(
  run: OriginRun,
  outcome: RecordedOutcome,
  result: StoredResult,
  preserves = false,
): Next {
  const { finding } = run.work;
  if (recordsOperation(run)) {
    return {
      kind: "draft",
      draft: { outcome, result, entry: null, holds: [], expectFiles: [], storesContent: [] },
      preserves,
    };
  }
  if (outcome === "already-present" && (finding !== null || (preserves && isDisk(run)))) {
    return {
      kind: "draft",
      draft: { outcome, result, entry: null, holds: [], expectFiles: [], storesContent: [] },
      preserves,
    };
  }
  if (finding !== null && outcome !== "already-present") return refused("not-committed", outcome);
  return done(outcome, result);
}

function isDisk(run: OriginRun): boolean {
  return run.work.origin === "server-disk";
}

/**
 * Whether the change's commit carries an operation record: a web or API change does (FR-022,
 * FR-038). A disk finding, applied by the watcher, startup or "use the disk version", has no
 * operation kind, so it commits none (owner decision, 2026-11-22).
 */
function recordsOperation(run: OriginRun): boolean {
  return run.work.origin === "web" || run.work.origin === "api";
}

/**
 * The frozen fields of a web or API change, as a device operation of the same kind records them.
 * The initiator names a path and a base, so the target is the base's file, or the named path when
 * the base names no file the vault knows (`base-unknown`).
 */
function frozenOfRun(run: OriginRun): Frozen {
  const { work } = run;
  const file = fileFactsOf(run).file?.fileId ?? null;
  const contentHash = work.content?.hash ?? null;
  const atPath: OperationTarget = { kind: "path", path: work.path };
  switch (work.action) {
    case "create":
      return { kind: "create", target: atPath, base: null, contentHash };
    case "edit":
    case "delete":
      return {
        kind: work.action,
        target: file === null ? atPath : { kind: "file", file },
        base: work.base,
        contentHash,
      };
    case "move":
      return {
        kind: "move",
        target:
          file === null || work.base === null || work.toPath === null
            ? atPath
            : { kind: "members", members: [{ file, base: work.base, toPath: work.toPath }] },
        base: work.base,
        contentHash: null,
      };
    default:
      return work.action satisfies never;
  }
}

/**
 * FR-022, FR-023: an operation ID that already has a record returns the recorded outcome, or
 * `operation-id-reused` when the frozen fields differ. Null when the ID has no record.
 */
function recordedAnswer(run: OriginRun): Next | null {
  const recorded = run.gathered.first?.operation ?? null;
  if (!recordsOperation(run) || recorded === null) return null;
  if (!sameFrozen(recorded, frozenOfRun(run))) return refused("operation-id-reused");
  return done(recorded.outcome, recorded.result);
}

function entryKind(
  run: OriginRun,
  action: "create" | "edit" | "move" | "delete",
): EntryDraft["kind"] {
  return isDisk(run) ? "server-disk" : action;
}

function revisionFor(
  run: OriginRun,
  ctx: StepContext,
  file: File | null,
  latest: Revision | null,
  fields: Pick<RevisionInput, "path" | "contentHash" | "size" | "state" | "changes" | "base"> &
    Partial<Pick<RevisionInput, "fileId" | "revisionId">>,
): Omit<RevisionInput, "seq"> {
  return {
    vault: run.work.vault,
    before: file,
    latest,
    revisionId: fields.revisionId ?? newRevisionId(ctx.random),
    fileId: fields.fileId ?? (file?.fileId as FileId),
    path: fields.path,
    canonicalKey: ctx.config.paths.canonicalKey(fields.path),
    contentHash: fields.contentHash,
    size: fields.size,
    state: fields.state,
    changes: fields.changes,
    origin: run.work.origin,
    operationId: run.operationId,
    base: fields.base,
  };
}

/** One revision as one entry, its result naming the file at `path`. */
function singleDraft(
  outcome: RecordedOutcome,
  kind: EntryDraft["kind"],
  revision: Omit<RevisionInput, "seq">,
  plain: EntryDraft["plain"],
  expect: Draft["expectFiles"],
  stores: readonly ContentHash[],
  result: StoredResult,
): Draft {
  return {
    outcome,
    result,
    entry: { kind, fileId: null, revisions: [revision], members: [], plain, resultRevision: 0 },
    holds: [],
    expectFiles: expect,
    storesContent: stores,
  };
}

/** Asks for the 16 copy-path candidates in one read (FR-133), or builds with the chosen one. */
function withCopyPath(
  run: OriginRun,
  ctx: StepContext,
  original: VaultPath,
  originalFile: FileId | null,
  build: (path: VaultPath, revisionId: RevisionId) => Next,
): Next {
  const { copy } = run.gathered;
  if (copy === null) {
    const revisionId = newRevisionId(ctx.random);
    const candidates = copyCandidates(ctx, original, revisionId);
    return {
      kind: "read",
      query: copyPathsQuery(ctx, run.work.vault, run.operationId, candidates),
      copyRevision: revisionId,
    };
  }
  if (copy.path === null) {
    // FR-133: the content stays as it stands, and the owner is told.
    return refused("copy-path-exhausted", undefined, [
      {
        kind: "conflict-copy-paths-exhausted",
        vault: run.work.vault,
        file: originalFile,
        path: original,
      },
    ]);
  }
  return build(copy.path, copy.revisionId);
}

function copyOf(run: OriginRun, ctx: StepContext, original: File, at: VaultPath): Next {
  const content = run.work.content as OriginContent;
  return withCopyPath(run, ctx, at, original.fileId, (path, revisionId) => ({
    kind: "draft",
    draft: conflictCopyDraft({
      vault: run.work.vault,
      operationId: run.operationId,
      origin: run.work.origin,
      paths: ctx.config.paths,
      original,
      fileId: newFileId(ctx.random),
      revisionId,
      path,
      contentHash: content.hash,
      size: content.size,
    }),
    preserves: true,
  }));
}

function decideCreateChange(run: OriginRun, ctx: StepContext): Next {
  const first = run.gathered.first as OpFacts;
  const content = run.work.content as OriginContent;
  const live: LiveContent[] = first.liveFiles.flatMap((file) => {
    const latest = revisionIn(run, file.latestRevision);
    return latest === null ? [] : [{ file, contentHash: latest.contentHash }];
  });
  const path = run.work.path;
  const decision = decideCreate({
    path,
    content: content.hash,
    liveFiles: live,
    paths: ctx.config.paths,
  });
  switch (decision.outcome) {
    case "path-rejected":
      return noEntry(run, "path-rejected", { reason: decision.reason });
    case "path-collision":
      return noEntry(run, "path-collision", { collidingPaths: decision.collidingPaths });
    case "already-present":
      return noEntry(run, "already-present", {
        revision: decision.existing.latestRevision,
        file: decision.existing.fileId,
        contentHash: content.hash,
        currentPath: decision.existing.path,
      });
    case "conflict-copy":
      return copyOf(run, ctx, decision.original, path);
    case "committed": {
      const fileId = newFileId(ctx.random);
      return {
        kind: "draft",
        draft: singleDraft(
          "committed",
          entryKind(run, "create"),
          revisionFor(run, ctx, null, null, {
            fileId,
            path,
            contentHash: content.hash,
            size: content.size,
            state: "live",
            changes: ["content", "path"],
            base: null,
          }),
          [write(fileId, path, content.hash)],
          [{ file: fileId, latestRevision: "absent" }],
          [content.hash],
          { file: fileId, currentPath: path, contentHash: content.hash },
        ),
        preserves: true,
      };
    }
    default:
      return decision satisfies never;
  }
}

function decideEditChange(run: OriginRun, ctx: StepContext): Next {
  const facts = fileFactsOf(run);
  const content = run.work.content as OriginContent;
  const file = facts.file;
  const base = revisionIn(run, run.work.base ?? undefined);
  const latest = revisionIn(run, file?.latestRevision);
  const decision = decideEdit({
    file,
    base,
    latest,
    latestContent: revisionIn(run, file?.latestContentRevision),
    content: content.hash,
    liveFiles: run.gathered.second?.liveFiles ?? [],
    paths: ctx.config.paths,
  });
  if (decision.outcome === "base-unknown") return noEntry(run, "base-unknown", {});
  const known = file as File;
  const current = latest as Revision;
  const hash = content.hash;
  switch (decision.outcome) {
    case "revived": {
      const build = (
        path: VaultPath,
        revisionId: RevisionId | undefined,
        moved: boolean,
      ): Next => ({
        kind: "draft",
        draft: singleDraft(
          "revived",
          "revival",
          revisionFor(run, ctx, known, current, {
            ...(revisionId === undefined ? {} : { revisionId }),
            path,
            contentHash: hash,
            size: content.size,
            state: "live",
            changes: moved ? ["content", "path"] : ["content"],
            base: run.work.base,
          }),
          [write(known.fileId, path, hash)],
          [{ file: known.fileId, latestRevision: known.latestRevision }],
          [hash],
          { file: known.fileId, currentPath: path, contentHash: hash },
        ),
        preserves: true,
      });
      if (decision.atLastPath) return build(current.path, undefined, false);
      return withCopyPath(run, ctx, current.path, known.fileId, (path, revisionId) =>
        build(path, revisionId, true),
      );
    }
    case "already-present":
      return noEntry(run, "already-present", {
        revision: decision.current.revisionId,
        file: known.fileId,
        contentHash: hash,
        currentPath: known.path,
      });
    case "committed":
      return {
        kind: "draft",
        draft: singleDraft(
          "committed",
          entryKind(run, "edit"),
          revisionFor(run, ctx, known, current, {
            path: known.path,
            contentHash: hash,
            size: content.size,
            state: "live",
            changes: ["content"],
            base: run.work.base,
          }),
          [write(known.fileId, known.path, hash)],
          [{ file: known.fileId, latestRevision: known.latestRevision }],
          [hash],
          { file: known.fileId, currentPath: known.path, contentHash: hash },
        ),
        preserves: true,
      };
    case "stale":
      return staleAsCopy(run, ctx, known, base, current);
    default:
      return decision satisfies never;
  }
}

/** FR-038: a stale server-origin edit commits its content as a conflict copy in the same step. */
function staleAsCopy(
  run: OriginRun,
  ctx: StepContext,
  known: File,
  base: Revision | null,
  current: Revision,
): Next {
  const hash = (run.work.content as OriginContent).hash;
  const copies: LiveContent[] = (fileFactsOf(run).copies ?? []).flatMap((copy) => {
    const latest = revisionIn(run, copy.latestRevision);
    return latest === null ? [] : [{ file: copy, contentHash: latest.contentHash }];
  });
  const decision = decideConflictCopy({
    file: known,
    base,
    latest: current,
    content: hash,
    copies,
  });
  switch (decision.outcome) {
    case "base-unknown":
      return noEntry(run, "base-unknown", {});
    case "already-present":
      if (decision.row === 2) {
        return noEntry(run, "already-present", {
          revision: decision.current.revisionId,
          file: known.fileId,
          contentHash: hash,
          currentPath: decision.current.path,
        });
      }
      return noEntry(
        run,
        "already-present",
        {
          copy: {
            file: decision.copy.fileId,
            path: decision.copy.path,
            revision: decision.copy.latestRevision,
          },
          contentHash: hash,
          currentPath: decision.copy.path,
        },
        true,
      );
    case "conflict-copy":
      return copyOf(run, ctx, known, decision.original.path);
    default:
      return decision satisfies never;
  }
}

function decideMoveChange(run: OriginRun, ctx: StepContext): Next {
  const facts = fileFactsOf(run);
  const first = run.gathered.first as OpFacts;
  const file = facts.file;
  const target = run.work.toPath as VaultPath;
  const latest = revisionIn(run, file?.latestRevision);
  const decision = decideMove({
    file,
    base: revisionIn(run, run.work.base ?? undefined),
    latest,
    latestPath: revisionIn(run, file?.latestPathRevision),
    target,
    liveFiles: first.liveFiles,
    paths: ctx.config.paths,
  });
  if (decision.outcome === "base-unknown") return noEntry(run, "base-unknown", {});
  const known = file as File;
  const current = latest as Revision;
  switch (decision.outcome) {
    case "path-rejected":
      return noEntry(run, "path-rejected", { reason: decision.reason });
    case "decide-as-delete":
      return decideDeleteChange(run, ctx, true);
    case "move-stale":
      return noEntry(
        run,
        "move-stale",
        decision.deleted
          ? { file: known.fileId }
          : { file: known.fileId, currentPath: decision.currentPath },
      );
    case "already-present":
      return noEntry(run, "already-present", {
        revision: current.revisionId,
        file: known.fileId,
        contentHash: current.contentHash,
        currentPath: target,
      });
    case "path-collision":
      return noEntry(run, "path-collision", { collidingPaths: decision.collidingPaths });
    case "committed":
      return {
        kind: "draft",
        draft: singleDraft(
          "committed",
          "move",
          revisionFor(run, ctx, known, current, {
            path: target,
            contentHash: current.contentHash,
            size: current.size,
            state: "live",
            changes: ["path"],
            base: run.work.base,
          }),
          [plainChange(known.fileId, 0, "move", known.path, target, current.contentHash)],
          [{ file: known.fileId, latestRevision: known.latestRevision }],
          [],
          { file: known.fileId, currentPath: target },
        ),
        preserves: false,
      };
    default:
      return decision satisfies never;
  }
}

/** The server's own name in a delete request and a hold record. */
export const SERVER_REQUESTER = "server";

function decideDeleteChange(run: OriginRun, ctx: StepContext, movedOut: boolean): Next {
  const facts = fileFactsOf(run);
  const file = facts.file;
  const baseId = run.work.base as RevisionId;
  const latest = revisionIn(run, file?.latestRevision);
  const decision = decideDelete({
    file,
    base: revisionIn(run, baseId),
    latest,
    guard: run.gathered.guard,
  });
  if (decision.outcome === "base-unknown") return noEntry(run, "base-unknown", {});
  const known = file as File;
  const current = latest as Revision;
  switch (decision.outcome) {
    case "already-present":
      return noEntry(run, "already-present", {
        revision: current.revisionId,
        file: known.fileId,
        contentHash: current.contentHash,
        currentPath: current.path,
      });
    case "delete-stale":
      return {
        kind: "draft",
        draft: {
          outcome: "delete-stale",
          result: { revision: current.revisionId, file: known.fileId, currentPath: known.path },
          entry: {
            kind: "conflict-note",
            fileId: known.fileId,
            revisions: [],
            members: [],
            plain: [],
            resultRevision: null,
          },
          holds: [],
          expectFiles: [{ file: known.fileId, latestRevision: known.latestRevision }],
          storesContent: [],
        },
        preserves: false,
      };
    case "consult-guard":
      return {
        kind: "guard",
        request: {
          vault: run.work.vault,
          device: SERVER_REQUESTER,
          file: known.fileId,
          base: baseId,
          operationId: run.operationId,
          movedOutOfSyncedSet: movedOut,
        },
      };
    case "delete-held":
      return {
        kind: "draft",
        draft: {
          outcome: "delete-held",
          result: { holdId: decision.holdId, file: known.fileId },
          entry: null,
          holds: [
            {
              holdId: decision.holdId,
              vaultId: run.work.vault,
              fileId: known.fileId,
              base: baseId,
              operationId: run.operationId,
              deviceId: SERVER_REQUESTER as DeviceId,
              state: "pending",
            },
          ],
          expectFiles: [{ file: known.fileId, latestRevision: known.latestRevision }],
          storesContent: [],
        },
        preserves: false,
      };
    case "committed":
      return {
        kind: "draft",
        draft: singleDraft(
          "committed",
          "delete",
          revisionFor(run, ctx, known, current, {
            path: known.path,
            contentHash: current.contentHash,
            size: current.size,
            state: "deleted",
            changes: ["content"],
            base: baseId,
          }),
          [plainChange(known.fileId, 0, "remove", known.path, null, null)],
          [{ file: known.fileId, latestRevision: known.latestRevision }],
          [],
          { file: known.fileId, currentPath: known.path },
        ),
        preserves: false,
      };
    default:
      return decision satisfies never;
  }
}

function decideChange(run: OriginRun, ctx: StepContext): Next {
  const recorded = recordedAnswer(run);
  if (recorded !== null) return recorded;
  switch (run.work.action) {
    case "create":
      return decideCreateChange(run, ctx);
    case "edit":
      return decideEditChange(run, ctx);
    case "move":
      return decideMoveChange(run, ctx);
    case "delete":
      return decideDeleteChange(run, ctx, false);
    default:
      return run.work.action satisfies never;
  }
}

function endWith(
  run: OriginRun,
  end: OriginEnd,
  plan: readonly PlannedServerEffect[] = [],
): OriginStep {
  return { run: null, plan, end, retry: run.retry };
}

function act(run: OriginRun, ctx: StepContext): OriginStep {
  const next = decideChange(run, ctx);
  switch (next.kind) {
    case "end":
      return endWith(run, next.end, next.alerts.map(alertEffect));
    case "read":
      return {
        run: { ...run, stage: "copy-paths", pendingCopy: next.copyRevision },
        plan: [{ kind: "read-op-facts", query: next.query }],
      };
    case "guard":
      return {
        run: { ...run, stage: "guard" },
        plan: [{ kind: "consult-guard", request: next.request }],
      };
    case "draft":
      return toCommit(run, next.draft, next.preserves, ctx);
    default:
      return next satisfies never;
  }
}

function toCommit(run: OriginRun, draft: Draft, preserves: boolean, ctx: StepContext): OriginStep {
  const { work } = run;
  const first = run.gathered.first as OpFacts;
  const missing = draft.storesContent.filter((hash) => !first.heldHashes.includes(hash));
  const storable = work.content !== null && work.content.source !== null;
  if (missing.some((hash) => hash !== work.content?.hash || !storable)) {
    return endWith(run, { kind: "refused", reason: "content-unavailable" });
  }
  if (draft.storesContent.length > 0 && first.quotaReached && missing.length > 0) {
    return endWith(run, { kind: "refused", reason: "not-committed", detail: "quota" }, [
      alertEffect({ kind: "quota", vault: work.vault }),
    ]);
  }
  const vault = first.vault ?? unopenedVault(work.vault);
  const hash = work.content?.hash;
  const preserve =
    preserves && isDisk(run) && hash !== undefined ? [{ path: work.path, hash }] : [];
  const findings = work.finding === null ? [] : [{ ...work.finding, state: "applied" as const }];
  const frozen = recordsOperation(run) ? frozenOfRun(run) : null;
  if (
    draft.entry === null &&
    draft.holds.length === 0 &&
    preserve.length === 0 &&
    findings.length === 0 &&
    frozen === null
  ) {
    return endWith(run, {
      kind: "done",
      outcome: draft.outcome,
      result: draft.result,
      committed: false,
      vault: null,
    });
  }
  const prepared = prepareCommit(
    draft,
    vault,
    run.operationId,
    work.epoch,
    ctx,
    {
      ...(preserve.length > 0 ? { preserveDisk: preserve } : {}),
      ...(findings.length > 0 ? { findings } : {}),
    },
    frozen,
  );
  if (prepared === "not-representable") {
    if (frozen !== null && draft.entry !== null) {
      // As for a device operation: the outcome is recorded, with no entry (FR-022).
      const recordOnly: Draft = {
        ...draft,
        outcome: "not-representable",
        result: { reason: "previous-version" },
        entry: null,
        storesContent: [],
      };
      return toCommit(run, recordOnly, false, ctx);
    }
    return endWith(run, { kind: "refused", reason: "not-representable" });
  }
  if (prepared === "exhausted") {
    return {
      ...endWith(
        run,
        { kind: "refused", reason: "sequence-exhausted" },
        exhaustedHold(vault, first.meta, ctx),
      ),
      hold: "sequence-exhausted",
    };
  }
  const commit: PlannedServerEffect = { kind: "commit", transaction: prepared.transaction };
  const content = work.content;
  if (content !== null && content.source !== null && missing.includes(content.hash)) {
    return {
      run: { ...run, stage: "store", prepared },
      plan: [
        {
          kind: "store-content",
          command: {
            vault: work.vault,
            hash: content.hash,
            size: content.size,
            source: content.source,
          },
        },
      ],
    };
  }
  return { run: { ...run, stage: "commit", prepared }, plan: [commit] };
}

function afterCommit(run: OriginRun, receipt: unknown, ctx: StepContext): OriginStep {
  const prepared = run.prepared as PreparedCommit;
  if (receipt === "precondition-failed") {
    const attempts = run.attempts + 1;
    if (attempts >= MAX_COMMIT_ATTEMPTS) {
      return endWith(run, { kind: "refused", reason: "commit-recheck-exhausted" }, [
        alertEffect({
          kind: "commit-recheck-exhausted",
          vault: run.work.vault,
          operationId: run.operationId,
        }),
      ]);
    }
    // FR-124: read the facts again and decide again.
    return readFirst({ ...run, attempts }, ctx);
  }
  if (receipt === "content-gone")
    return endWith(run, { kind: "refused", reason: "content-unavailable" });
  if (!isCommitReceipt(receipt)) return { run, plan: [] };
  const end: OriginEnd = {
    kind: "done",
    outcome: prepared.outcome,
    result: prepared.result,
    committed: true,
    vault: prepared.vaultAfter,
  };
  const published = publishCommit(prepared, run.work.epoch, ctx);
  if (published.plan.length === 0) return endWith(run, end);
  if (published.plain === null) {
    return { run: { ...run, stage: "published", ended: end }, plan: published.plan };
  }
  return {
    run: { ...run, stage: "plain", ended: end, plain: published.plain },
    plan: published.plan,
  };
}

/** Takes the result of the last effect the run planned. A result it cannot read stops the run. */
export function advanceOrigin(
  run: OriginRun,
  effect: string,
  value: unknown,
  ctx: StepContext,
): OriginStep {
  const stall: OriginStep = { run, plan: [] };
  switch (run.stage) {
    case "facts-1": {
      if (effect !== "read-op-facts" || !isOpFacts(value)) return stall;
      const first = value.facts;
      const next: OriginRun = { ...run, gathered: { ...run.gathered, first } };
      const baseFile = first.revisions.find((r) => r.revisionId === run.work.base)?.fileId ?? null;
      if (run.work.file === null && baseFile !== null) {
        return {
          run: { ...next, stage: "facts-file" },
          plan: [
            {
              kind: "read-op-facts",
              query: {
                ...emptyQuery(run),
                file: baseFile,
                revisions: run.work.base === null ? [] : [run.work.base],
                copiesOf: baseFile,
              },
            },
          ],
        };
      }
      return readSecond(next, ctx);
    }
    case "facts-file":
      if (effect !== "read-op-facts" || !isOpFacts(value)) return stall;
      return readSecond({ ...run, gathered: { ...run.gathered, fileFacts: value.facts } }, ctx);
    case "facts-2":
      if (effect !== "read-op-facts" || !isOpFacts(value)) return stall;
      return act({ ...run, gathered: { ...run.gathered, second: value.facts } }, ctx);
    case "copy-paths": {
      if (effect !== "read-op-facts" || !isOpFacts(value) || run.pendingCopy === null) return stall;
      const original = copyOriginal(run);
      const path =
        original === null ? null : chooseCopyPath(ctx, original, run.pendingCopy, value.facts);
      const copy = { revisionId: run.pendingCopy, path };
      return act({ ...run, pendingCopy: null, gathered: { ...run.gathered, copy } }, ctx);
    }
    case "guard":
      if (effect !== "consult-guard" || !isGuardAnswer(value)) return stall;
      return act({ ...run, gathered: { ...run.gathered, guard: value } }, ctx);
    case "store": {
      if (effect !== "store-content") return stall;
      const prepared = run.prepared as PreparedCommit;
      return {
        run: { ...run, stage: "commit" },
        plan: [{ kind: "commit", transaction: prepared.transaction }],
      };
    }
    case "commit":
      if (effect !== "commit") return stall;
      return afterCommit(run, value, ctx);
    case "published":
      return endWith(run, run.ended as OriginEnd);
    case "plain": {
      if (effect !== "apply-plain-file" || run.plain === null || !isPlainFileResult(value)) {
        return stall;
      }
      const step = onPlainResult(run.plain, value);
      const retry = run.retry || step.retry;
      if (step.run !== null) return { run: { ...run, plain: step.run, retry }, plan: step.plan };
      return { run: null, plan: step.plan, end: run.ended as OriginEnd, retry };
    }
    default:
      return run.stage satisfies never;
  }
}

function readSecond(run: OriginRun, ctx: StepContext): OriginStep {
  const query = secondQuery(run, ctx);
  if (query.revisions.length === 0 && query.paths.length === 0) return act(run, ctx);
  return { run: { ...run, stage: "facts-2" }, plan: [{ kind: "read-op-facts", query }] };
}

/** The path the copy candidates were built from: P for a create, else F's latest path. */
function copyOriginal(run: OriginRun): VaultPath | null {
  if (run.work.action === "create") return run.work.path;
  const file = fileFactsOf(run).file;
  if (file === null) return null;
  return revisionIn(run, file.latestRevision)?.path ?? file.path;
}

/** The typed answer an initiator receives. */
export function actionResultOf(end: OriginEnd): ActionResult {
  if (end.kind === "refused") return end;
  return { kind: "done", outcome: end.outcome, result: end.result };
}

// A web or API change, one lane input (FR-038).

export interface OriginJob {
  readonly job: "origin";
  readonly correlation: string;
  readonly run: OriginRun;
}

type WebChange = Extract<ServerOriginChange, { readonly origin: "web" | "api" }>;

/** Starts a web or API change whose base, when it needs one, the machine has already checked. */
export function beginWebChange(
  correlation: string,
  change: WebChange,
  ctx: StepContext,
): Advance<OriginJob> {
  const refuse = (reason: ActionRefusalReason): Advance<OriginJob> => ({
    job: null,
    plan: [answerInitiator(correlation, { kind: "refused", reason })],
  });
  const bytes = change.content;
  const needsContent = change.action === "create" || change.action === "edit";
  if (needsContent && !(bytes instanceof Uint8Array)) return refuse("content-required");
  if (change.action === "move" && typeof change.toPath !== "string")
    return refuse("content-required");
  const content: OriginContent | null =
    needsContent && bytes instanceof Uint8Array
      ? {
          hash: sha256ContentHash(bytes),
          size: toByteSize(bytes.length),
          source: { kind: "bytes", bytes },
        }
      : null;
  const started = startOrigin(
    {
      vault: change.vault,
      origin: change.origin,
      action: change.action,
      path: change.path,
      file: null,
      base: change.action === "create" ? null : change.base,
      content,
      toPath: change.action === "move" ? (change.toPath ?? null) : null,
      finding: null,
      epoch: ctx.epoch,
    },
    ctx,
  );
  return originAdvance(correlation, started);
}

function originAdvance(correlation: string, step: OriginStep): Advance<OriginJob> {
  if (step.run !== null) {
    return { job: { job: "origin", correlation, run: step.run }, plan: step.plan };
  }
  const end = step.end as OriginEnd;
  return {
    job: null,
    plan: [...step.plan, answerInitiator(correlation, actionResultOf(end))],
    ...(step.retry === true ? { retryPlainFiles: true } : {}),
    ...(step.hold === undefined ? {} : { hold: step.hold }),
  };
}

export function advanceOriginJob(
  job: OriginJob,
  effect: string,
  value: unknown,
  ctx: StepContext,
): Advance<OriginJob> {
  return originAdvance(job.correlation, advanceOrigin(job.run, effect, value, ctx));
}

// Disk findings: startup step 5 for a vault, and a disk-watcher change for one path (FR-132).

type DiskStage = "facts" | "revisions" | "guard" | "applying" | "retain" | "record" | "putback";

/** Decides a vault's findings, or a path's. */
export interface DiskRun {
  readonly vault: VaultId;
  readonly epoch: EpochId;
  /** Every finding of the vault at startup, or the one path a disk-watcher change names. */
  readonly scope: "vault" | VaultPath;
  readonly findings: readonly DiskFinding[];
  readonly stage: DiskStage;
  readonly facts: OpFacts | null;
  /** The journal's content of each restored old copy's file, by file. */
  readonly journal: readonly { readonly file: FileId; readonly hash: ContentHash }[];
  /** The revision-creating findings, as records, in the order offered to the guard. */
  readonly offered: readonly DiskFindingRecord[];
  /** The guard held the batch. */
  readonly heldBatch: boolean;
  /** Offered findings left to apply, and the one whose run is in progress. */
  readonly toApply: readonly DiskFindingRecord[];
  readonly applying: OriginRun | null;
  /** The finding whose run is in progress. */
  readonly current: DiskFindingRecord | null;
  /** The server's clock when the findings were read. */
  readonly foundAt: ServerTimeMs;
  /** Findings to record as `held`: the guard held them, or applying them was refused. */
  readonly toHold: readonly DiskFindingRecord[];
  /** The head once every applied finding is committed. */
  readonly head: Vault | null;
  readonly attempts: number;
  readonly plain: PlainRun | null;
  readonly putBack: readonly PendingPlainChange[];
  readonly retry: boolean;
  readonly operationId: OperationId;
}

export interface DiskStep {
  readonly run: DiskRun | null;
  readonly plan: readonly PlannedServerEffect[];
  /** Set when the run ends: whether the plain-file retry timer must run. */
  readonly retry?: boolean;
}

/** Starts deciding the findings of a `disk-check`, for the whole vault or for one path. */
export function startDiskRun(
  vault: VaultId,
  epoch: EpochId,
  scope: "vault" | VaultPath,
  found: readonly DiskFinding[],
  ctx: StepContext,
): DiskStep {
  const findings = scope === "vault" ? found : found.filter((finding) => finding.path === scope);
  const run: DiskRun = {
    vault,
    epoch,
    scope,
    findings,
    stage: "facts",
    facts: null,
    journal: [],
    offered: [],
    heldBatch: false,
    toApply: [],
    applying: null,
    current: null,
    foundAt: ctx.nowMs,
    toHold: [],
    head: null,
    attempts: 0,
    plain: null,
    putBack: [],
    retry: false,
    operationId: newOperationId(ctx.random),
  };
  return readDiskFacts(run);
}

function readDiskFacts(run: DiskRun): DiskStep {
  const { findings } = run;
  const paths = findings.map((finding) => finding.path);
  const scoped = run.scope === "vault" ? [] : [run.scope];
  const restored = findings.filter((finding) => finding.category === "restored-old-copy");
  const hashes = findings.flatMap((finding) => {
    const hash = hashOfFinding(finding);
    return hash === null ? [] : [hash];
  });
  const files = findings.flatMap((finding) => {
    const file = fileOfFinding(finding);
    return file === null ? [] : [file];
  });
  const query: OpFactsQuery = {
    vault: run.vault,
    operationId: run.operationId,
    file: null,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [...new Set(hashes)],
    files: [...new Set(files)],
    findingsAt: [...new Set([...paths, ...scoped])],
    openFindings: run.scope === "vault",
    plainAt: restored.map((finding) => finding.path),
  };
  return {
    run: { ...run, stage: "facts", facts: null, journal: [] },
    plan: [{ kind: "read-op-facts", query }],
  };
}

function diskRecords(run: DiskRun): readonly DiskFindingRecord[] {
  return run.facts?.findings ?? [];
}

function fileRecord(run: DiskRun, file: FileId | null): File | null {
  if (file === null) return null;
  return run.facts?.files.find((known) => known.fileId === file) ?? null;
}

/** Offers the findings that would create revisions to the guard as one batch (FR-132). */
function offer(run: DiskRun, ctx: StepContext): DiskStep {
  const records = diskRecords(run);
  const files = run.facts?.files ?? [];
  const offered = run.findings
    .filter(
      (finding) => createsRevision(finding) && openRecordOf(records, run.vault, finding) === null,
    )
    .map((finding) =>
      newRecord(records, run.vault, finding, {
        state: "held",
        baseRevision: baseOfFinding(finding, files),
        foundAt: ctx.nowMs,
      }),
    );
  const head = run.facts?.vault ?? unopenedVault(run.vault);
  const next: DiskRun = { ...run, offered, head, toHold: [], toApply: [], heldBatch: false };
  if (offered.length === 0) return retain(next);
  const edited = offered.filter((record) => record.category === "genuine-edit").length;
  return {
    run: { ...next, stage: "guard" },
    plan: [
      {
        kind: "consult-disk-guard",
        batch: {
          vault: run.vault,
          batchId: diskBatchId(offered.map((record) => record.findingId)),
          edited,
          created: offered.length - edited,
        },
      },
    ],
  };
}

function findingOf(run: DiskRun, record: DiskFindingRecord): DiskFinding {
  return run.findings.find((finding) => finding.path === record.path) as DiskFinding;
}

/** The next guard-approved finding enters the FR-038 pipeline, one at a time. */
function applyNext(
  run: DiskRun,
  ctx: StepContext,
  prefix: readonly PlannedServerEffect[],
): DiskStep {
  const [record, ...rest] = run.toApply;
  if (record === undefined) {
    const step = retain({ ...run, applying: null });
    return { ...step, plan: [...prefix, ...step.plan] };
  }
  const finding = findingOf(run, record);
  const size = "size" in finding ? finding.size : 0;
  const started = startOrigin(
    {
      vault: run.vault,
      origin: "server-disk",
      action: record.fileId === null ? "create" : "edit",
      path: record.path,
      file: record.fileId,
      base: record.baseRevision,
      content: {
        hash: record.contentHash as ContentHash,
        size: toByteSize(size),
        source: { kind: "disk", path: record.path },
      },
      toPath: null,
      finding: null,
      epoch: run.epoch,
    },
    ctx,
  );
  const next: DiskRun = { ...run, toApply: rest, stage: "applying", current: record };
  return onApplied(next, record, started, ctx, prefix);
}

function onApplied(
  run: DiskRun,
  record: DiskFindingRecord,
  step: OriginStep,
  ctx: StepContext,
  prefix: readonly PlannedServerEffect[],
): DiskStep {
  const retry = run.retry || step.retry === true;
  if (step.run !== null) {
    return { run: { ...run, applying: step.run, retry }, plan: [...prefix, ...step.plan] };
  }
  const end = step.end as OriginEnd;
  // A finding the pipeline could not commit stays held for the owner, its content retained
  // (FR-133). One whose content the journal already has needs nothing more.
  const kept = end.kind === "refused" || (!end.committed && end.outcome !== "already-present");
  const toHold = kept ? [...run.toHold, record] : run.toHold;
  const head = end.kind === "done" && end.vault !== null ? end.vault : run.head;
  // The next finding needs the store's head, so it reads its own facts.
  const next: DiskRun = { ...run, toHold, head, applying: null, retry };
  return applyNext(next, ctx, [...prefix, ...step.plan]);
}

interface RetainItem {
  readonly hash: ContentHash;
  readonly size: ByteSize;
  readonly source: ContentSource;
}

/** Content the records will name and the vault does not hold yet (FR-139, FR-140). */
function toRetain(run: DiskRun): RetainItem[] {
  const held = new Set(run.facts?.heldHashes ?? []);
  const out: RetainItem[] = [];
  const add = (item: RetainItem): void => {
    if (held.has(item.hash) || out.some((known) => known.hash === item.hash)) return;
    out.push(item);
  };
  for (const record of run.toHold) {
    const finding = findingOf(run, record);
    const size = "size" in finding ? finding.size : 0;
    add({
      hash: record.contentHash as ContentHash,
      size: toByteSize(size),
      source: { kind: "disk", path: record.path },
    });
  }
  for (const finding of run.findings) {
    const hash = hashOfFinding(finding);
    if (hash === null) continue;
    if (finding.category === "emptied") {
      add({ hash, size: toByteSize(0), source: { kind: "bytes", bytes: new Uint8Array(0) } });
    } else if (finding.category === "restored-old-copy") {
      const size = run.facts?.heldSizes.find((s) => s.hash === hash)?.size;
      if (size === undefined) {
        // Not held, so the size is learnt by reading it from the disk with the hash checked.
        add({
          hash,
          size: toByteSize(sizeOnRecord(run, finding)),
          source: { kind: "disk", path: finding.path },
        });
      }
    }
  }
  return out;
}

/** The size of a restored old copy: the size of the revision it matches. */
function sizeOnRecord(
  run: DiskRun,
  finding: Extract<DiskFinding, { category: "restored-old-copy" }>,
): number {
  return run.facts?.revisions.find((r) => r.revisionId === finding.matches)?.size ?? 0;
}

function retain(run: DiskRun): DiskStep {
  const items = toRetain(run);
  if (items.length === 0) return record(run);
  return {
    run: { ...run, stage: "retain" },
    plan: items.map((item) => ({
      kind: "store-content",
      command: { vault: run.vault, hash: item.hash, size: item.size, source: item.source },
    })),
  };
}

/** The next ordinal for a change at `seq` of `file` (data-model 2.14). */
export function nextOrdinal(
  changes: readonly PendingPlainChange[],
  seq: bigint,
  file: FileId,
): number {
  const used = changes.filter((c) => c.seq === seq && c.fileId === file).map((c) => c.ordinal);
  return used.length === 0 ? 0 : Math.max(...used) + 1;
}

/**
 * One commit records every finding of the batch, ends the open records whose difference is gone,
 * and for each restored old copy preserves the found hash and adds the change that puts it back
 * when the path has none (FR-132, FR-139, FR-140, data-model section 6).
 */
function record(run: DiskRun): DiskStep {
  const records = diskRecords(run);
  const files = run.facts?.files ?? [];
  const vault = run.head ?? run.facts?.vault ?? unopenedVault(run.vault);
  const foundAt = run.foundAt;
  const findings: DiskFindingRecord[] = [...run.toHold];
  const preserve: { path: VaultPath; hash: ContentHash }[] = [];
  const pendingPlain: PendingPlainChange[] = [];
  const putBack: PendingPlainChange[] = [];
  const changes = run.facts?.plainChanges ?? [];
  for (const finding of run.findings) {
    if (createsRevision(finding)) continue;
    const open = openRecordOf(records, run.vault, finding);
    if (open === null) {
      findings.push(
        newRecord(records, run.vault, finding, {
          state: "flagged",
          baseRevision: baseOfFinding(finding, files),
          foundAt,
        }),
      );
    }
    if (finding.category !== "restored-old-copy") continue;
    preserve.push({ path: finding.path, hash: finding.hash });
    const unapplied = changes.filter(
      (c) => c.state === "pending" && (c.toPath === finding.path || c.fromPath === finding.path),
    );
    if (unapplied.length > 0) {
      putBack.push(...unapplied);
      continue;
    }
    const journal = run.journal.find((known) => known.file === finding.file);
    const change: PendingPlainChange = {
      vaultId: run.vault,
      seq: vault.head,
      fileId: finding.file,
      ordinal: toSafeCount(nextOrdinal([...changes, ...pendingPlain], vault.head, finding.file)),
      // A revision deleted or moved from its path leaves nothing there in the journal's state.
      ...(journal === undefined || fileRecord(run, finding.file)?.path !== finding.path
        ? { action: "remove", fromPath: finding.path, toPath: null, contentHash: null }
        : { action: "write", fromPath: null, toPath: finding.path, contentHash: journal.hash }),
      state: "pending",
      preservedDiskHashes: [finding.hash],
    };
    pendingPlain.push(change);
    putBack.push(change);
  }
  const foundPaths = new Set(run.findings.map((finding) => finding.path));
  const inScope = (r: DiskFindingRecord): boolean => run.scope === "vault" || r.path === run.scope;
  for (const open of records) {
    if (!isOpenRecord(open) || !inScope(open) || open.category === "restored-old-copy") continue;
    if (foundPaths.has(open.path)) continue;
    // The disk matches the journal again at this path, so the record ends (FR-139).
    findings.push({ ...open, state: "resolved" });
  }
  const next: DiskRun = { ...run, putBack };
  if (findings.length === 0 && preserve.length === 0 && pendingPlain.length === 0) {
    return putBackStep(next, []);
  }
  // A put-back change is a change to its file, so the commit expects that file's latest revision
  // (simulation-kernel K12, table-h rule 11).
  const putBackFiles = [...new Set(pendingPlain.map((change) => change.fileId))].flatMap((id) => {
    const file = fileRecord(run, id);
    return file === null ? [] : [{ file: file.fileId, latestRevision: file.latestRevision }];
  });
  const transaction: CommitTransaction = {
    vault: run.vault,
    expect: { head: vault.head, files: putBackFiles },
    ...(findings.length > 0 ? { findings } : {}),
    ...(preserve.length > 0 ? { preserveDisk: preserve } : {}),
    ...(pendingPlain.length > 0 ? { pendingPlain } : {}),
  };
  return { run: { ...next, stage: "record" }, plan: [{ kind: "commit", transaction }] };
}

function heldAlert(run: DiskRun): PlannedServerEffect[] {
  if (run.toHold.length === 0) return [];
  const edited = run.toHold.filter((r) => r.category === "genuine-edit").length;
  return [
    alertEffect({
      kind: "disk-changes-held",
      vault: run.vault,
      batchId: diskBatchId(run.toHold.map((r) => r.findingId)),
      edited,
      created: run.toHold.length - edited,
    }),
  ];
}

/** Puts restored old copies back once their records are durable (FR-140). */
function putBackStep(run: DiskRun, prefix: readonly PlannedServerEffect[]): DiskStep {
  const started = startPlainRun(run.putBack, false);
  const alerts = heldAlert(run);
  if (started === null) {
    return { run: null, plan: [...prefix, ...alerts], retry: run.retry };
  }
  return {
    run: { ...run, stage: "putback", plain: started.run },
    plan: [...prefix, ...alerts, ...started.plan],
  };
}

export function advanceDiskRun(
  run: DiskRun,
  effect: string,
  value: unknown,
  ctx: StepContext,
): DiskStep {
  const stall: DiskStep = { run, plan: [] };
  switch (run.stage) {
    case "facts": {
      if (effect !== "read-op-facts" || !isOpFacts(value)) return stall;
      const facts = value.facts;
      const next: DiskRun = { ...run, facts };
      const restored = run.findings.filter((f) => f.category === "restored-old-copy");
      const latest = restored.flatMap((finding) => {
        const file = fileRecord(next, fileOfFinding(finding));
        return file === null ? [] : [file.latestRevision];
      });
      const matches = restored.flatMap((f) =>
        f.category === "restored-old-copy" ? [f.matches] : [],
      );
      if (latest.length === 0 && matches.length === 0) return offer(next, ctx);
      return {
        run: { ...next, stage: "revisions" },
        plan: [
          {
            kind: "read-op-facts",
            query: {
              vault: run.vault,
              operationId: run.operationId,
              file: null,
              revisions: [...new Set([...latest, ...matches])],
              paths: [],
              canonicalKeys: [],
              hashes: [],
            },
          },
        ],
      };
    }
    case "revisions": {
      if (effect !== "read-op-facts" || !isOpFacts(value)) return stall;
      const facts = run.facts as OpFacts;
      const revisions = value.facts.revisions;
      const journal = run.findings.flatMap((finding) => {
        if (finding.category !== "restored-old-copy") return [];
        const file = fileRecord(run, finding.file);
        const latest = revisions.find((r) => r.revisionId === file?.latestRevision);
        return latest === undefined || latest.state !== "live"
          ? []
          : [{ file: finding.file, hash: latest.contentHash }];
      });
      return offer(
        { ...run, journal, facts: { ...facts, revisions: [...facts.revisions, ...revisions] } },
        ctx,
      );
    }
    case "guard": {
      const answer = value as { kind?: unknown } | null;
      if (
        effect !== "consult-disk-guard" ||
        (answer?.kind !== "apply" && answer?.kind !== "hold")
      ) {
        return stall;
      }
      if (answer.kind === "hold") {
        return retain({ ...run, heldBatch: true, toHold: run.offered });
      }
      return applyNext({ ...run, toApply: run.offered }, ctx, []);
    }
    case "applying": {
      const applying = run.applying;
      if (applying === null) return stall;
      const step = advanceOrigin(applying, effect, value, ctx);
      return onApplied(run, run.current as DiskFindingRecord, step, ctx, []);
    }
    case "retain":
      if (effect !== "store-content") return stall;
      return record(run);
    case "record": {
      if (effect !== "commit") return stall;
      if (value === "precondition-failed" || value === "content-gone") {
        const attempts = run.attempts + 1;
        if (attempts >= MAX_COMMIT_ATTEMPTS) {
          return {
            run: null,
            plan: [
              alertEffect({
                kind: "commit-recheck-exhausted",
                vault: run.vault,
                operationId: null,
              }),
            ],
            retry: run.retry,
          };
        }
        return readDiskFacts({
          ...run,
          attempts,
          offered: [],
          toHold: [],
          toApply: [],
          head: null,
        });
      }
      if (!isCommitReceipt(value)) return stall;
      return putBackStep(run, []);
    }
    case "putback": {
      if (effect !== "apply-plain-file" || run.plain === null || !isPlainFileResult(value)) {
        return stall;
      }
      const step = onPlainResult(run.plain, value);
      const retry = run.retry || step.retry;
      if (step.run !== null) return { run: { ...run, plain: step.run, retry }, plan: step.plan };
      return { run: null, plan: step.plan, retry };
    }
    default:
      return run.stage satisfies never;
  }
}

/** Results this run reads must have the right shape, or it stops rather than guess (M7). */
export function isDiskFindings(value: unknown): value is readonly DiskFinding[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as { category?: unknown }).category === "string" &&
        typeof (item as { path?: unknown }).path === "string",
    )
  );
}

// A disk-watcher change, one lane input.

export interface DiskWatchJob {
  readonly job: "disk-watch";
  readonly vault: VaultId;
  readonly path: VaultPath;
  /** Null while `disk-check` runs. */
  readonly run: DiskRun | null;
}

/** A disk-watcher change re-reads the disk, so it decides what is there now, not what it saw. */
export function beginDiskWatch(vault: VaultId, path: VaultPath): Advance<DiskWatchJob> {
  return {
    job: { job: "disk-watch", vault, path, run: null },
    plan: [{ kind: "disk-check", vault }],
  };
}

export function advanceDiskWatch(
  job: DiskWatchJob,
  effect: string,
  value: unknown,
  ctx: StepContext,
): Advance<DiskWatchJob> {
  const step =
    job.run === null
      ? effect === "disk-check" && isDiskFindings(value)
        ? startDiskRun(job.vault, ctx.epoch, job.path, value, ctx)
        : null
      : advanceDiskRun(job.run, effect, value, ctx);
  if (step === null) return { job, plan: [] };
  if (step.run !== null) return { job: { ...job, run: step.run }, plan: step.plan };
  return { job: null, plan: step.plan, ...(step.retry === true ? { retryPlainFiles: true } : {}) };
}
