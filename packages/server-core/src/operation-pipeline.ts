/**
 * The operation pipeline (machine-interface section 4.5, FR-021 to FR-027, FR-039, FR-124).
 *
 * ```text
 * for each operation, in listed order and independently:
 *   read-op-facts (and a second read for the revisions the first one named)
 *   an operation record exists: return its original result, or operation-id-reused
 *   decide with the table for its kind (a delete may consult the guard, a copy reads 16 paths,
 *     a merge asks the merge policy for row 3, checks the content is held, then validates row 4)
 *   content the vault lacks: content-missing, recording nothing
 *   quota reached: retry-later, recording nothing, alerting the owner
 *   commit (entry, revisions, files, position, operation record, plain changes, expect)
 *     precondition-failed: read and decide again, and after 3 failures retry-later
 *     content-gone: content-missing, recording nothing
 *   record-evidence, then a hint to every live-update connection of the vault (FR-102)
 *   apply-plain-file for each change (a failure alerts and never withholds the result)
 * send the response once every operation is decided
 * ```
 *
 * Content reaches the blob store through upload sessions before an operation names it, so a
 * device operation never needs `store-content`: its content is either held, or missing.
 */
import {
  type ByteSize,
  type CanonicalKey,
  type ContentHash,
  type DeviceId,
  type EpochId,
  type FileId,
  type FolderMoveMember,
  type HistoryCheck,
  type HoldId,
  isAcknowledging,
  type JournalEntryKind,
  type OfferResponse,
  type Operation,
  type OperationId,
  type OperationResult,
  type PathPolicy,
  type PushResponse,
  type ReconcileOffer,
  type RevisionId,
  type RevisionOrigin,
  type Seq,
  toByteSize,
  toSafeCount,
  type ValidationResult,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import { decideOfferOp } from "./cold-start.js";
import { decideConflictCopy } from "./decide/conflict-copy.js";
import { type CreateDecision, decideCreate, type LiveContent } from "./decide/create.js";
import { decideDelete, type GuardAnswer } from "./decide/delete.js";
import { decideEdit } from "./decide/edit.js";
import { decideFolderMove, type MemberFacts } from "./decide/folder-move.js";
import { decideMerge, type Mergeability } from "./decide/merge.js";
import { decideMove } from "./decide/move.js";
import { isFreeCopyPath } from "./decide/paths.js";
import type { PlannedServerEffect } from "./effects.js";
import { genesis, nextCheck } from "./journal/chain.js";
import { type Audience, positionRecord } from "./journal/positions.js";
import {
  buildEntry,
  buildRevision,
  newFileId,
  newRevisionId,
  presentable,
  type RevisionInput,
} from "./journal/revisions.js";
import { assignSequence } from "./journal/sequence.js";
import {
  type Addressee,
  type Advance,
  alertEffect,
  finished,
  position,
  qualify,
  type StepContext,
  sendEffect,
  stamp,
} from "./pipeline.js";
import { isPlainFileResult, onPlainResult, type PlainRun, startPlainRun } from "./plain-files.js";
import type {
  CommitTransaction,
  DeleteHold,
  DeviceRecord,
  File,
  JournalMember,
  OperationRecord,
  OperationTarget,
  OpFacts,
  OpFactsQuery,
  OwnerAlert,
  PendingPlainChange,
  PlainChangeAction,
  RecordedOutcome,
  Revision,
  ServerMeta,
  StoredResult,
  Vault,
} from "./ports/index.js";
import { beginHold } from "./sync-hold.js";
import { representableAtEvery } from "./versions.js";

/** After this many consecutive `precondition-failed` results an operation gets `retry-later`. */
export const MAX_COMMIT_ATTEMPTS = 3;
export const COPY_PATH_ATTEMPTS = 16;

export const RETRY_REASONS = {
  copyPathExhausted: "copy-path-exhausted",
  quota: "quota",
  recheckExhausted: "commit-recheck-exhausted",
  sequenceExhausted: "sequence-exhausted",
} as const;

/** What a push answers against, fixed when the request was accepted. */
export interface Session {
  readonly to: Addressee;
  readonly audience: Audience;
  /** The current epoch, which qualifies every reference in the answer (FR-005). */
  readonly epoch: EpochId;
  readonly meta: ServerMeta;
  /** The vault as the last commit left it. */
  readonly vault: Vault;
  /** The device record as the last commit left it. */
  readonly device: DeviceRecord;
}

interface Gathered {
  readonly first: OpFacts | null;
  readonly second: OpFacts | null;
  readonly copy: { readonly revisionId: RevisionId; readonly path: VaultPath | null } | null;
  readonly guard: GuardAnswer | null;
  /** Table M row 3: the merge policy's answer for F's current path. */
  readonly mergeability: Mergeability | null;
  /** Table M row 4: the merged bytes, read once the server is known to hold them. */
  readonly merged: Uint8Array | null;
  /** Table M row 4: the validator's answer for the merged bytes. */
  readonly validation: ValidationResult | null;
}

const NOTHING_GATHERED: Gathered = {
  first: null,
  second: null,
  copy: null,
  guard: null,
  mergeability: null,
  merged: null,
  validation: null,
};

type Stage =
  | "facts-1"
  | "facts-2"
  | "copy-paths"
  | "guard"
  | "mergeability"
  | "merge-content"
  | "validation"
  | "commit"
  | "published"
  | "plain"
  | "holding";

interface InFlight {
  readonly assembled: Assembled;
}

/**
 * What the lane decides: a push's operations, or a reconcile's offers (Table K, `cold-start.ts`).
 * Offers take the same steps, so a repeated offer meets its operation record, content the vault
 * lacks is answered `content-missing`, and a copy path is read like any other (FR-069, FR-073).
 */
export type LaneOperation = Operation | ReconcileOffer;

/** The response that answers the lane's decisions. */
export type LaneAnswer = "push-result" | "offer-result";

export interface PushJob {
  readonly session: Session;
  readonly answers: LaneAnswer;
  readonly operations: readonly LaneOperation[];
  readonly index: number;
  readonly results: readonly OperationResult[];
  readonly stage: Stage;
  readonly gathered: Gathered;
  readonly attempts: number;
  readonly inFlight: InFlight | null;
  readonly plain: PlainRun | null;
  readonly retry: boolean;
  /** Set once the sequences ran out, so every later operation is deferred (rule N6). */
  readonly exhausted: boolean;
  /** The revision ID the copy-path candidates were built from, while they are read (FR-133). */
  readonly pendingCopy: RevisionId | null;
}

// Frozen fields (FR-020, FR-023).

/** The fields of an operation record that a retry under the same operation ID must repeat. */
export interface Frozen {
  readonly kind: OperationRecord["kind"];
  readonly target: OperationTarget | null;
  readonly base: RevisionId | null;
  readonly contentHash: ContentHash | null;
}

function frozenOf(op: LaneOperation): Frozen {
  switch (op.kind) {
    case "create":
      return {
        kind: op.kind,
        target: { kind: "path", path: op.path },
        base: null,
        contentHash: op.content.hash,
      };
    case "edit":
    case "conflict-copy":
      return {
        kind: op.kind,
        target: { kind: "file", file: op.file },
        base: op.base.revision,
        contentHash: op.content.hash,
      };
    case "merge":
      return {
        kind: op.kind,
        target: { kind: "file", file: op.file },
        base: op.base.revision,
        contentHash: op.merged.hash,
      };
    case "move":
      return {
        kind: op.kind,
        target: {
          kind: "members",
          members: [{ file: op.file, base: op.base.revision, toPath: op.toPath }],
        },
        base: op.base.revision,
        contentHash: null,
      };
    case "folder-move":
      return {
        kind: op.kind,
        target: {
          kind: "members",
          members: op.members.map((m) => ({
            file: m.file,
            base: m.base.revision,
            toPath: m.toPath,
          })),
        },
        base: null,
        contentHash: null,
      };
    case "delete":
      return {
        kind: op.kind,
        target: { kind: "file", file: op.file },
        base: op.base.revision,
        contentHash: null,
      };
    case "reconcile-offer":
      return {
        kind: op.kind,
        target: { kind: "path", path: op.path },
        base: null,
        contentHash: op.content.hash,
      };
    default:
      return op satisfies never;
  }
}

function sameTarget(a: OperationTarget | null, b: OperationTarget | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind === "path" && b.kind === "path") return a.path === b.path;
  if (a.kind === "file" && b.kind === "file") return a.file === b.file;
  if (a.kind === "members" && b.kind === "members") {
    return (
      a.members.length === b.members.length &&
      a.members.every((m, i) => {
        const other = b.members[i];
        return (
          other !== undefined &&
          m.file === other.file &&
          m.base === other.base &&
          m.toPath === other.toPath
        );
      })
    );
  }
  return false;
}

export function sameFrozen(record: OperationRecord, frozen: Frozen): boolean {
  return (
    record.kind === frozen.kind &&
    record.base === frozen.base &&
    record.contentHash === frozen.contentHash &&
    sameTarget(record.target, frozen.target)
  );
}

// Reading facts.

function emptyQuery(vault: VaultId, operationId: OperationId): OpFactsQuery {
  return {
    vault,
    operationId,
    file: null,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
  };
}

function firstQuery(vault: VaultId, op: LaneOperation, paths: PathPolicy): OpFactsQuery {
  const base = emptyQuery(vault, op.operationId);
  const at = (path: VaultPath) => ({ paths: [path], canonicalKeys: [paths.canonicalKey(path)] });
  switch (op.kind) {
    case "create":
      return { ...base, ...at(op.path), hashes: [op.content.hash] };
    case "edit":
      return { ...base, file: op.file, revisions: [op.base.revision], hashes: [op.content.hash] };
    case "move":
      return { ...base, file: op.file, revisions: [op.base.revision], ...at(op.toPath) };
    case "delete":
      return { ...base, file: op.file, revisions: [op.base.revision] };
    case "folder-move":
      return {
        ...base,
        files: op.members.map((m) => m.file),
        revisions: op.members.map((m) => m.base.revision),
        paths: op.members.map((m) => m.toPath),
        canonicalKeys: op.members.map((m) => paths.canonicalKey(m.toPath)),
      };
    case "merge":
      return {
        ...base,
        file: op.file,
        revisions: [op.base.revision],
        hashes: [op.deviceVersion.hash, op.merged.hash],
      };
    case "conflict-copy":
      return {
        ...base,
        file: op.file,
        revisions: [op.base.revision],
        hashes: [op.content.hash],
        copiesOf: op.file,
      };
    case "reconcile-offer": {
      // Table K reads K's live files and nested paths, the copies made from K, and K's history.
      const key = paths.canonicalKey(op.path);
      return {
        ...base,
        ...at(op.path),
        hashes: [op.content.hash],
        copiesAt: key,
        historyOf: { hash: op.content.hash, canonicalKey: key },
      };
    }
    default:
      return op satisfies never;
  }
}

/** The second read: the latest revisions of every file the first read found. */
function secondQuery(vault: VaultId, op: LaneOperation, first: OpFacts): OpFactsQuery {
  const base = emptyQuery(vault, op.operationId);
  const latestOf = (file: File) => [
    file.latestRevision,
    file.latestContentRevision,
    file.latestPathRevision,
  ];
  const files = op.kind === "folder-move" ? first.files : first.file === null ? [] : [first.file];
  const revisions = [
    ...files.flatMap(latestOf),
    ...first.liveFiles.map((f) => f.latestRevision),
    ...(first.copies ?? []).map((f) => f.latestRevision),
  ];
  const lastPath = op.kind === "edit" && first.file !== null ? [first.file.path] : [];
  return {
    ...base,
    revisions: [...new Set(revisions)],
    paths: lastPath,
    canonicalKeys: lastPath.map((path) => first.file?.canonicalKey ?? (path as never)),
  };
}

function readEffect(query: OpFactsQuery): PlannedServerEffect {
  return { kind: "read-op-facts", query };
}

export function revisionIn(
  facts: readonly (OpFacts | null)[],
  id: RevisionId | undefined,
): Revision | null {
  if (id === undefined) return null;
  for (const set of facts) {
    const found = set?.revisions.find((revision) => revision.revisionId === id);
    if (found !== undefined) return found;
  }
  return null;
}

// Drafts: what one decision commits, before its sequence is known.

export interface EntryDraft {
  readonly kind: JournalEntryKind;
  readonly fileId: FileId | null;
  /**
   * In order. A later revision of a file already listed continues from the earlier one, so both
   * revisions of a `merged` outcome take consecutive ordinals (data-model 2.5).
   */
  readonly revisions: readonly Omit<RevisionInput, "seq">[];
  /** For a folder move: one member per revision, in the same order. */
  readonly members: readonly { readonly fromPath: VaultPath; readonly toPath: VaultPath }[];
  readonly plain: readonly Omit<
    PendingPlainChange,
    "vaultId" | "seq" | "state" | "preservedDiskHashes"
  >[];
  /** Which revision the result's `revision` names, or null for a conflict note. */
  readonly resultRevision: number | null;
  /** True for a `merged` outcome (FR-029). */
  readonly autoMerged?: boolean;
  /** Set on `hold-resolved`, and on the `conflict-note` of an accepted hold gone stale (FR-037). */
  readonly holdId?: HoldId;
  /** The device whose change this is, kept with the stored entry alone (data-model 2.6). */
  readonly device?: DeviceId | null;
}

export interface Draft {
  readonly outcome: RecordedOutcome;
  readonly result: StoredResult;
  readonly entry: EntryDraft | null;
  readonly holds: readonly DeleteHold[];
  readonly expectFiles: CommitTransaction["expect"]["files"];
  /** The content the outcome stores, all of which must be held (FR-025). */
  readonly storesContent: readonly ContentHash[];
  /**
   * Held content the commit pins from retention for a further window, such as the content a
   * `matched-history` outcome matched (FR-069). The store confirms it is held inside the commit.
   */
  readonly pins?: readonly ContentHash[];
}

export type Next =
  | {
      readonly kind: "answer";
      readonly result: OperationResult;
      readonly alerts: readonly OwnerAlert[];
    }
  | {
      readonly kind: "read";
      readonly stage: Stage;
      readonly query: OpFactsQuery;
      readonly copyRevision?: RevisionId;
    }
  | { readonly kind: "guard"; readonly request: import("./ports/index.js").DeleteRequest }
  /** One read-only effect whose result the job takes at `stage`. */
  | { readonly kind: "ask"; readonly stage: Stage; readonly effect: PlannedServerEffect }
  | { readonly kind: "draft"; readonly draft: Draft };

export function recordOnly(outcome: RecordedOutcome, result: StoredResult): Next {
  return {
    kind: "draft",
    draft: { outcome, result, entry: null, holds: [], expectFiles: [], storesContent: [] },
  };
}

export interface DecideContext {
  readonly op: LaneOperation;
  readonly job: PushJob;
  readonly ctx: StepContext;
}

function deferred(
  d: DecideContext,
  outcome: "content-missing" | "retry-later",
  detail: { reason?: string; missing?: readonly ContentHash[] },
  alerts: readonly OwnerAlert[] = [],
): Next {
  const result: OperationResult = { operationId: d.op.operationId, outcome };
  if (detail.reason !== undefined) result.reason = detail.reason;
  if (detail.missing !== undefined) result.missingContent = [...detail.missing];
  return { kind: "answer", result, alerts };
}

export function sizeOf(facts: OpFacts, hash: ContentHash, claimed: number): ByteSize {
  return facts.heldSizes.find((held) => held.hash === hash)?.size ?? toByteSize(claimed);
}

export function revisionInput(
  d: DecideContext,
  file: File | null,
  latest: Revision | null,
  fields: Pick<RevisionInput, "path" | "contentHash" | "size" | "state" | "changes" | "base"> &
    Partial<Pick<RevisionInput, "fileId" | "revisionId" | "conflictCopyOf" | "role">>,
): Omit<RevisionInput, "seq"> {
  const paths = d.ctx.config.paths;
  return {
    vault: d.job.session.audience.vault,
    before: file,
    latest,
    revisionId: fields.revisionId ?? newRevisionId(d.ctx.random),
    fileId: fields.fileId ?? (file?.fileId as FileId),
    path: fields.path,
    canonicalKey: paths.canonicalKey(fields.path),
    contentHash: fields.contentHash,
    size: fields.size,
    state: fields.state,
    changes: fields.changes,
    origin: "device",
    operationId: d.op.operationId,
    base: fields.base,
    ...(fields.conflictCopyOf === undefined ? {} : { conflictCopyOf: fields.conflictCopyOf }),
    ...(fields.role === undefined ? {} : { role: fields.role }),
  };
}

/** Asks for the 16 copy-path candidates in one read (FR-133), or takes the chosen one. */
export function withCopyPath(
  d: DecideContext,
  original: VaultPath,
  original_file: FileId | null,
  build: (path: VaultPath, revisionId: RevisionId) => Next,
): Next {
  const { copy } = d.job.gathered;
  if (copy === null) {
    const revisionId = newRevisionId(d.ctx.random);
    const candidates = copyCandidates(d.ctx, original, revisionId);
    return {
      kind: "read",
      stage: "copy-paths",
      query: copyPathsQuery(d.ctx, d.job.session.audience.vault, d.op.operationId, candidates),
      copyRevision: revisionId,
    };
  }
  if (copy.path === null) {
    return deferred(d, "retry-later", { reason: RETRY_REASONS.copyPathExhausted }, [
      {
        kind: "conflict-copy-paths-exhausted",
        vault: d.job.session.audience.vault,
        file: original_file,
        path: original,
      },
    ]);
  }
  return build(copy.path, copy.revisionId);
}

/** The 16 candidates of `ConflictCopyPathPolicy` for one copy revision, in attempt order (FR-133). */
export function copyCandidates(
  ctx: Pick<StepContext, "config">,
  original: VaultPath,
  revisionId: RevisionId,
): VaultPath[] {
  const out: VaultPath[] = [];
  for (let attempt = 0; attempt < COPY_PATH_ATTEMPTS; attempt++) {
    out.push(ctx.config.conflictCopyPaths.candidate(original, revisionId, attempt));
  }
  return out;
}

/** A read of every candidate at once: the live files at their paths and keys (FR-133). */
export function copyPathsQuery(
  ctx: Pick<StepContext, "config">,
  vault: VaultId,
  operationId: OperationId,
  candidates: readonly VaultPath[],
): OpFactsQuery {
  return {
    ...emptyQuery(vault, operationId),
    paths: [...candidates],
    canonicalKeys: candidates.map((path) => ctx.config.paths.canonicalKey(path)),
  };
}

/** The first free candidate, given the read of all 16, or null when none is free (FR-133). */
export function chooseCopyPath(
  ctx: Pick<StepContext, "config">,
  original: VaultPath,
  revisionId: RevisionId,
  facts: OpFacts,
): VaultPath | null {
  const live = facts.liveFiles.filter((file) => file.state === "live").map((file) => file.path);
  for (const candidate of copyCandidates(ctx, original, revisionId)) {
    if (isFreeCopyPath(ctx.config.paths, candidate, live)) return candidate;
  }
  return null;
}

// The decision for each kind.

function decideCreateOp(d: DecideContext, op: Extract<Operation, { kind: "create" }>): Next {
  const first = d.job.gathered.first as OpFacts;
  const second = d.job.gathered.second;
  const live: LiveContent[] = first.liveFiles.flatMap((file) => {
    const latest = revisionIn([second, first], file.latestRevision);
    return latest === null ? [] : [{ file, contentHash: latest.contentHash }];
  });
  const decision: CreateDecision = decideCreate({
    path: op.path,
    content: op.content.hash,
    liveFiles: live,
    paths: d.ctx.config.paths,
  });
  const hash = op.content.hash;
  const size = sizeOf(first, hash, op.content.size);
  switch (decision.outcome) {
    case "path-rejected":
      return recordOnly("path-rejected", { reason: decision.reason });
    case "path-collision":
      return recordOnly("path-collision", { collidingPaths: decision.collidingPaths });
    case "already-present":
      return recordOnly("already-present", {
        revision: decision.existing.latestRevision,
        file: decision.existing.fileId,
        contentHash: hash,
        currentPath: decision.existing.path,
      });
    case "conflict-copy": {
      const original = decision.original;
      return withCopyPath(d, op.path, original.fileId, (path, revisionId) =>
        copyDraftFor(d, original, path, revisionId, hash, size),
      );
    }
    case "committed": {
      const fileId = newFileId(d.ctx.random);
      return {
        kind: "draft",
        draft: {
          outcome: "committed",
          result: { file: fileId, currentPath: op.path, contentHash: hash },
          entry: {
            kind: "create",
            fileId: null,
            revisions: [
              revisionInput(d, null, null, {
                fileId,
                path: op.path,
                contentHash: hash,
                size,
                state: "live",
                changes: ["content", "path"],
                base: null,
              }),
            ],
            members: [],
            plain: [write(fileId, op.path, hash)],
            resultRevision: 0,
          },
          holds: [],
          expectFiles: [{ file: fileId, latestRevision: "absent" }],
          storesContent: [hash],
        },
      };
    }
    default:
      return decision satisfies never;
  }
}

/** What a new conflict copy needs, from whichever lane input made it (FR-030, FR-133). */
export interface ConflictCopyInput {
  readonly vault: VaultId;
  readonly operationId: OperationId;
  readonly origin: RevisionOrigin;
  readonly paths: PathPolicy;
  /** The file the copy is made from. Its current revision is never changed. */
  readonly original: File;
  /** The new file's ID and its first revision's ID, which the copy path was built from. */
  readonly fileId: FileId;
  readonly revisionId: RevisionId;
  /** A free candidate from `chooseCopyPath`. */
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
  readonly size: ByteSize;
  /**
   * The canonical key the copy was made from, when it is not the original's: a reconcile offer at
   * K that only a nested path blocks names K, so a repeat of it finds this copy (FR-073).
   */
  readonly madeFrom?: CanonicalKey;
}

/**
 * The commit of a new conflict copy: a new file with `conflictCopyOf` naming the original, written
 * to its plain path, with the original's current revision required to be unchanged (FR-030). The
 * result names the original as `file` and the new file as `copy`.
 */
export function conflictCopyDraft(input: ConflictCopyInput): Draft {
  const { original, fileId, revisionId, path, contentHash } = input;
  return {
    outcome: "conflict-copy",
    result: {
      contentHash,
      file: original.fileId,
      copy: { file: fileId, path, revision: revisionId },
    },
    entry: {
      kind: "conflict-copy",
      fileId: null,
      revisions: [
        {
          vault: input.vault,
          before: null,
          latest: null,
          revisionId,
          fileId,
          path,
          canonicalKey: input.paths.canonicalKey(path),
          contentHash,
          size: input.size,
          state: "live",
          changes: ["content", "path"],
          origin: input.origin,
          operationId: input.operationId,
          base: null,
          conflictCopyOf: {
            fileId: original.fileId,
            canonicalKey: input.madeFrom ?? original.canonicalKey,
          },
        },
      ],
      members: [],
      plain: [write(fileId, path, contentHash)],
      resultRevision: null,
    },
    holds: [],
    expectFiles: [
      { file: fileId, latestRevision: "absent" },
      { file: original.fileId, latestRevision: original.latestRevision },
    ],
    storesContent: [contentHash],
  };
}

function copyDraftFor(
  d: DecideContext,
  original: File,
  path: VaultPath,
  revisionId: RevisionId,
  contentHash: ContentHash,
  size: ByteSize,
): Next {
  return {
    kind: "draft",
    draft: conflictCopyDraft({
      vault: d.job.session.audience.vault,
      operationId: d.op.operationId,
      origin: "device",
      paths: d.ctx.config.paths,
      original,
      fileId: newFileId(d.ctx.random),
      revisionId,
      path,
      contentHash,
      size,
    }),
  };
}

export function write(
  fileId: FileId,
  path: VaultPath,
  hash: ContentHash,
): EntryDraft["plain"][number] {
  return {
    fileId,
    ordinal: toSafeCount(0),
    action: "write",
    fromPath: null,
    toPath: path,
    contentHash: hash,
  };
}

export function plainChange(
  fileId: FileId,
  ordinal: number,
  action: PlainChangeAction,
  fromPath: VaultPath | null,
  toPath: VaultPath | null,
  contentHash: ContentHash | null,
): EntryDraft["plain"][number] {
  return { fileId, ordinal: toSafeCount(ordinal), action, fromPath, toPath, contentHash };
}

function decideEditOp(d: DecideContext, op: Extract<Operation, { kind: "edit" }>): Next {
  const { first, second } = d.job.gathered as { first: OpFacts; second: OpFacts | null };
  const file = first.file;
  const base = revisionIn([first], op.base.revision);
  const latest = revisionIn([second, first], file?.latestRevision);
  const latestContent = revisionIn([second, first], file?.latestContentRevision);
  const decision = decideEdit({
    file,
    base,
    latest,
    latestContent,
    content: op.content.hash,
    liveFiles: second?.liveFiles ?? [],
    paths: d.ctx.config.paths,
  });
  const hash = op.content.hash;
  const size = sizeOf(first, hash, op.content.size);
  if (decision.outcome === "base-unknown") return recordOnly("base-unknown", {});
  const known = file as File;
  const current = latest as Revision;
  switch (decision.outcome) {
    case "revived": {
      const build = (
        path: VaultPath,
        revisionId: RevisionId | undefined,
        moved: boolean,
      ): Next => ({
        kind: "draft",
        draft: {
          outcome: "revived",
          result: { file: known.fileId, currentPath: path, contentHash: hash },
          entry: {
            kind: "revival",
            fileId: null,
            revisions: [
              revisionInput(d, known, current, {
                ...(revisionId === undefined ? {} : { revisionId }),
                path,
                contentHash: hash,
                size,
                state: "live",
                changes: moved ? ["content", "path"] : ["content"],
                base: op.base.revision,
              }),
            ],
            members: [],
            plain: [write(known.fileId, path, hash)],
            resultRevision: 0,
          },
          holds: [],
          expectFiles: [{ file: known.fileId, latestRevision: known.latestRevision }],
          storesContent: [hash],
        },
      });
      if (decision.atLastPath) return build(current.path, undefined, false);
      return withCopyPath(d, current.path, known.fileId, (path, revisionId) =>
        build(path, revisionId, true),
      );
    }
    case "already-present":
      return recordOnly("already-present", {
        revision: decision.current.revisionId,
        file: known.fileId,
        contentHash: hash,
        currentPath: known.path,
      });
    case "committed":
      return {
        kind: "draft",
        draft: {
          outcome: "committed",
          result: { file: known.fileId, currentPath: known.path, contentHash: hash },
          entry: {
            kind: "edit",
            fileId: null,
            revisions: [
              revisionInput(d, known, current, {
                path: known.path,
                contentHash: hash,
                size,
                state: "live",
                changes: ["content"],
                base: op.base.revision,
              }),
            ],
            members: [],
            plain: [write(known.fileId, known.path, hash)],
            resultRevision: 0,
          },
          holds: [],
          expectFiles: [{ file: known.fileId, latestRevision: known.latestRevision }],
          storesContent: [hash],
        },
      };
    case "stale":
      return recordOnly("stale", { revision: decision.current.revisionId, file: known.fileId });
    default:
      return decision satisfies never;
  }
}

function decideDeleteFor(
  d: DecideContext,
  fileId: FileId,
  baseId: RevisionId,
  movedOutOfSyncedSet: boolean,
): Next {
  const { first, second, guard } = d.job.gathered as {
    first: OpFacts;
    second: OpFacts | null;
    guard: GuardAnswer | null;
  };
  const file = first.file;
  const base = revisionIn([first], baseId);
  const latest = revisionIn([second, first], file?.latestRevision);
  const decision = decideDelete({ file, base, latest, guard });
  if (decision.outcome === "base-unknown") return recordOnly("base-unknown", {});
  const known = file as File;
  const current = latest as Revision;
  const vault = d.job.session.audience.vault;
  switch (decision.outcome) {
    case "already-present":
      return recordOnly("already-present", {
        revision: current.revisionId,
        file: known.fileId,
        contentHash: current.contentHash,
        currentPath: current.path,
      });
    case "delete-stale":
      // FR-036: a stale delete journals a conflict note that changes no file.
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
      };
    case "consult-guard":
      return {
        kind: "guard",
        request: {
          vault,
          device: d.job.session.audience.device,
          file: fileId,
          base: baseId,
          operationId: d.op.operationId,
          movedOutOfSyncedSet,
        },
      };
    case "delete-held":
      return {
        kind: "draft",
        draft: {
          outcome: "delete-held",
          result: { holdId: decision.holdId, file: known.fileId },
          entry: null,
          holds: [heldDelete(d, decision.holdId, known.fileId, baseId)],
          expectFiles: [{ file: known.fileId, latestRevision: known.latestRevision }],
          storesContent: [],
        },
      };
    case "committed":
      return {
        kind: "draft",
        draft: {
          outcome: "committed",
          result: { file: known.fileId, currentPath: known.path },
          entry: {
            kind: "delete",
            fileId: null,
            revisions: [
              revisionInput(d, known, current, {
                path: known.path,
                contentHash: current.contentHash,
                size: current.size,
                state: "deleted",
                changes: ["content"],
                base: baseId,
              }),
            ],
            members: [],
            plain: [plainChange(known.fileId, 0, "remove", known.path, null, null)],
            resultRevision: 0,
          },
          holds: [],
          expectFiles: [{ file: known.fileId, latestRevision: known.latestRevision }],
          storesContent: [],
        },
      };
    default:
      return decision satisfies never;
  }
}

function heldDelete(
  d: DecideContext,
  holdId: HoldId,
  fileId: FileId,
  base: RevisionId,
): DeleteHold {
  const { audience } = d.job.session;
  return {
    holdId,
    vaultId: audience.vault,
    fileId,
    base,
    operationId: d.op.operationId,
    deviceId: audience.device as DeviceId,
    state: "pending",
  };
}

function decideMoveOp(d: DecideContext, op: Extract<Operation, { kind: "move" }>): Next {
  const { first, second } = d.job.gathered as { first: OpFacts; second: OpFacts | null };
  const file = first.file;
  const latest = revisionIn([second, first], file?.latestRevision);
  const decision = decideMove({
    file,
    base: revisionIn([first], op.base.revision),
    latest,
    latestPath: revisionIn([second, first], file?.latestPathRevision),
    target: op.toPath,
    liveFiles: first.liveFiles,
    paths: d.ctx.config.paths,
  });
  if (decision.outcome === "base-unknown") return recordOnly("base-unknown", {});
  const known = file as File;
  const current = latest as Revision;
  switch (decision.outcome) {
    case "path-rejected":
      return recordOnly("path-rejected", { reason: decision.reason });
    case "decide-as-delete":
      return decideDeleteFor(d, op.file, op.base.revision, true);
    case "move-stale":
      return recordOnly(
        "move-stale",
        decision.deleted
          ? { file: known.fileId }
          : { file: known.fileId, currentPath: decision.currentPath },
      );
    case "already-present":
      return recordOnly("already-present", {
        revision: current.revisionId,
        file: known.fileId,
        contentHash: current.contentHash,
        currentPath: op.toPath,
      });
    case "path-collision":
      return recordOnly("path-collision", { collidingPaths: decision.collidingPaths });
    case "committed":
      return {
        kind: "draft",
        draft: {
          outcome: "committed",
          result: { file: known.fileId, currentPath: op.toPath },
          entry: {
            kind: "move",
            fileId: null,
            revisions: [
              revisionInput(d, known, current, {
                path: op.toPath,
                contentHash: current.contentHash,
                size: current.size,
                state: "live",
                changes: ["path"],
                base: op.base.revision,
              }),
            ],
            members: [],
            plain: [
              plainChange(known.fileId, 0, "move", known.path, op.toPath, current.contentHash),
            ],
            resultRevision: 0,
          },
          holds: [],
          expectFiles: [{ file: known.fileId, latestRevision: known.latestRevision }],
          storesContent: [],
        },
      };
    default:
      return decision satisfies never;
  }
}

function decideFolderMoveOp(
  d: DecideContext,
  op: Extract<Operation, { kind: "folder-move" }>,
): Next {
  const { first, second } = d.job.gathered as { first: OpFacts; second: OpFacts | null };
  const fileOf = (id: FileId): File | null =>
    first.files.find((file) => file.fileId === id) ?? null;
  const members: MemberFacts[] = op.members.map((member: FolderMoveMember) => {
    const file = fileOf(member.file);
    return {
      file,
      base: revisionIn([first], member.base.revision),
      latest: revisionIn([second, first], file?.latestRevision),
      latestPath: revisionIn([second, first], file?.latestPathRevision),
      target: member.toPath,
    };
  });
  const decision = decideFolderMove({
    members,
    liveFiles: first.liveFiles,
    paths: d.ctx.config.paths,
  });
  // Single-file result fields name the first member, because the wire table requires them.
  const lead = members[0];
  const leadFile = lead?.file ?? null;
  const leadLatest = lead?.latest ?? null;
  switch (decision.outcome) {
    case "base-unknown":
      return recordOnly("base-unknown", {});
    case "path-rejected":
      return recordOnly("path-rejected", { reason: decision.reason });
    case "path-collision":
      return recordOnly("path-collision", { collidingPaths: decision.collidingPaths });
    case "already-present":
      return recordOnly("already-present", {
        ...(leadFile === null ? {} : { file: leadFile.fileId, currentPath: leadFile.path }),
        ...(leadLatest === null
          ? {}
          : { revision: leadLatest.revisionId, contentHash: leadLatest.contentHash }),
      });
    case "move-stale":
      return recordOnly(
        "move-stale",
        leadFile === null
          ? {}
          : leadLatest?.state === "live"
            ? { file: leadFile.fileId, currentPath: leadFile.path }
            : { file: leadFile.fileId },
      );
    case "committed": {
      const moving = decision.moving.map(
        (index) => members[index] as MemberFacts & { file: File; latest: Revision },
      );
      const revisions = moving.map((member) =>
        revisionInput(d, member.file, member.latest, {
          path: member.target,
          contentHash: member.latest.contentHash,
          size: member.latest.size,
          state: "live",
          changes: ["path"],
          base: op.members.find((m) => m.file === member.file.fileId)?.base.revision ?? null,
        }),
      );
      const leadMoving = moving[0] as MemberFacts & { file: File };
      return {
        kind: "draft",
        draft: {
          outcome: "committed",
          result: {
            file: leadMoving.file.fileId,
            currentPath: leadMoving.target,
            skippedMembers: decision.skipped,
          },
          entry: {
            kind: "folder-move",
            fileId: null,
            revisions,
            members: moving.map((member) => ({
              fromPath: member.file.path,
              toPath: member.target,
            })),
            plain: moving.map((member, ordinal) =>
              plainChange(
                member.file.fileId,
                ordinal,
                "move",
                member.file.path,
                member.target,
                member.latest.contentHash,
              ),
            ),
            resultRevision: 0,
          },
          holds: [],
          expectFiles: moving.map((member) => ({
            file: member.file.fileId,
            latestRevision: member.file.latestRevision,
          })),
          storesContent: [],
        },
      };
    }
    default:
      return decision satisfies never;
  }
}

/**
 * Table M (FR-029, machine-interface section 4.5): rows 1 to 3, then the check that the server
 * holds both versions, then the merged bytes are read and validated for row 4, then one commit of
 * the device-version and merged revisions.
 */
function decideMergeOp(d: DecideContext, op: Extract<Operation, { kind: "merge" }>): Next {
  const { first, second, mergeability, merged, validation } = d.job.gathered as Gathered & {
    first: OpFacts;
  };
  const file = first.file;
  const decision = decideMerge({
    file,
    base: revisionIn([first], op.base.revision),
    latest: revisionIn([second, first], file?.latestRevision),
    latestContent: revisionIn([second, first], file?.latestContentRevision),
    mergeability,
    validation,
  });
  if (decision.outcome === "base-unknown") return recordOnly("base-unknown", {});
  const known = file as File;
  switch (decision.outcome) {
    case "stale":
      return recordOnly("stale", { revision: decision.current.revisionId, file: known.fileId });
    case "consult-mergeability":
      return {
        kind: "ask",
        stage: "mergeability",
        effect: { kind: "validate-merge", check: "mergeability", path: known.path },
      };
    case "merge-rejected":
      return recordOnly("merge-rejected", { reason: decision.reason });
    case "validate": {
      const missing = missingOf(first, [op.deviceVersion.hash, op.merged.hash]);
      if (missing.length > 0) return deferred(d, "content-missing", { missing });
      if (merged === null) {
        return {
          kind: "ask",
          stage: "merge-content",
          effect: {
            kind: "read-content",
            range: {
              vault: d.job.session.audience.vault,
              hash: op.merged.hash,
              offset: toByteSize(0),
              length: sizeOf(first, op.merged.hash, op.merged.size),
            },
          },
        };
      }
      return {
        kind: "ask",
        stage: "validation",
        effect: { kind: "validate-merge", check: "content", path: known.path, content: merged },
      };
    }
    case "merged":
      return { kind: "draft", draft: mergedDraft(d, op, known, decision.current) };
    default:
      return decision satisfies never;
  }
}

/**
 * A `merged` outcome: the device's version as a history revision and the merged content as the
 * current revision, at one sequence, in an entry marked auto-merged (FR-029, data-model 2.5).
 */
function mergedDraft(
  d: DecideContext,
  op: Extract<Operation, { kind: "merge" }>,
  known: File,
  current: Revision,
): Draft {
  const first = d.job.gathered.first as OpFacts;
  const device = op.deviceVersion.hash;
  const merged = op.merged.hash;
  const deviceVersion = revisionInput(d, known, current, {
    path: current.path,
    contentHash: device,
    size: sizeOf(first, device, op.deviceVersion.size),
    state: "live",
    changes: ["content"],
    base: op.base.revision,
    role: "device-version",
  });
  // The merged revision continues from the device version, and names the server's current
  // revision as its other parent, because it merges the two (FR-003).
  const mergedRevision = revisionInput(d, known, current, {
    path: current.path,
    contentHash: merged,
    size: sizeOf(first, merged, op.merged.size),
    state: "live",
    changes: ["content"],
    base: current.revisionId,
    role: "merged",
  });
  return {
    outcome: "merged",
    result: {
      file: known.fileId,
      currentPath: current.path,
      contentHash: merged,
      revision: mergedRevision.revisionId,
      deviceVersionRevision: deviceVersion.revisionId,
    },
    entry: {
      kind: "merge",
      fileId: null,
      revisions: [deviceVersion, mergedRevision],
      members: [],
      plain: [write(known.fileId, current.path, merged)],
      resultRevision: 1,
      autoMerged: true,
    },
    holds: [],
    expectFiles: [{ file: known.fileId, latestRevision: known.latestRevision }],
    storesContent: [device, merged],
  };
}

/** FR-030: base-unknown, content already current, an existing live copy, or a new copy. */
function decideConflictCopyOp(
  d: DecideContext,
  op: Extract<Operation, { kind: "conflict-copy" }>,
): Next {
  const { first, second } = d.job.gathered as { first: OpFacts; second: OpFacts | null };
  const file = first.file;
  const copies: LiveContent[] = (first.copies ?? []).flatMap((copy) => {
    const latest = revisionIn([second, first], copy.latestRevision);
    return latest === null ? [] : [{ file: copy, contentHash: latest.contentHash }];
  });
  const hash = op.content.hash;
  const decision = decideConflictCopy({
    file,
    base: revisionIn([first], op.base.revision),
    latest: revisionIn([second, first], file?.latestRevision),
    content: hash,
    copies,
  });
  switch (decision.outcome) {
    case "base-unknown":
      return recordOnly("base-unknown", {});
    case "already-present":
      if (decision.row === 2) {
        return recordOnly("already-present", {
          revision: decision.current.revisionId,
          file: decision.current.fileId,
          contentHash: hash,
          currentPath: decision.current.path,
        });
      }
      // Naming the copy: `copy` takes the place of `revision` and `file` (wire-protocol section 5).
      return recordOnly("already-present", {
        copy: {
          file: decision.copy.fileId,
          path: decision.copy.path,
          revision: decision.copy.latestRevision,
        },
        contentHash: hash,
        currentPath: decision.copy.path,
      });
    case "conflict-copy": {
      const original = file as File;
      const size = sizeOf(first, hash, op.content.size);
      return withCopyPath(d, decision.original.path, original.fileId, (path, revisionId) =>
        copyDraftFor(d, original, path, revisionId, hash, size),
      );
    }
    default:
      return decision satisfies never;
  }
}

function decideOperation(d: DecideContext): Next {
  const { op, job } = d;
  const first = job.gathered.first as OpFacts;
  const recorded = first.operation;
  if (recorded !== null) {
    if (!sameFrozen(recorded, frozenOf(op))) {
      return {
        kind: "answer",
        result: { operationId: op.operationId, outcome: "operation-id-reused" },
        alerts: [],
      };
    }
    const { session } = job;
    return {
      kind: "answer",
      result: qualify(
        d.ctx.config.cryptoPort,
        session.audience,
        session.epoch,
        op.operationId,
        recorded.outcome,
        recorded.result,
      ),
      alerts: [],
    };
  }
  switch (op.kind) {
    case "create":
      return decideCreateOp(d, op);
    case "edit":
      return decideEditOp(d, op);
    case "move":
      return decideMoveOp(d, op);
    case "delete":
      return decideDeleteFor(d, op.file, op.base.revision, op.movedOutOfSyncedSet);
    case "folder-move":
      return decideFolderMoveOp(d, op);
    case "merge":
      return decideMergeOp(d, op);
    case "conflict-copy":
      return decideConflictCopyOp(d, op);
    case "reconcile-offer":
      return decideOfferOp(d, op);
    default:
      return op satisfies never;
  }
}

// Assembling the commit once the sequence is known.

interface Assembled {
  readonly transaction: CommitTransaction;
  readonly outcome: RecordedOutcome;
  readonly result: StoredResult;
  readonly vaultAfter: Vault;
  readonly deviceAfter: DeviceRecord;
  readonly plain: readonly PendingPlainChange[];
  readonly hasEntry: boolean;
  /** Every hash the commit relies on, stored or pinned: what `content-gone` reports missing. */
  readonly storesContent: readonly ContentHash[];
}

/** The vault before its first commit: head 0 and `check(0)` (data-model 2.7). */
export function unopenedVault(vault: VaultId): Vault {
  return {
    vaultId: vault,
    nextSeq: 1n as Seq,
    head: 0n as Seq,
    headCheck: genesis(vault),
    entryCount: toSafeCount(0),
  };
}

function assemble(
  draft: Draft,
  job: PushJob,
  op: LaneOperation,
  ctx: StepContext,
): Assembled | "exhausted" | "not-representable" {
  const { session } = job;
  const first = job.gathered.first as OpFacts;
  const vault = first.vault ?? session.vault;
  const vaultId = session.audience.vault;
  const acknowledging = isAcknowledging(draft.outcome);
  const deviceAfter: DeviceRecord = acknowledging
    ? { ...session.device, lastAckAt: ctx.nowMs }
    : session.device;
  const frozen = frozenOf(op);
  const pins = draft.pins ?? [];
  const relied = [...draft.storesContent, ...pins.filter((h) => !draft.storesContent.includes(h))];
  // A pin commits with the outcome it serves, so the two cannot part (FR-069, data-model 7).
  const base: Omit<CommitTransaction, "operation"> = {
    vault: vaultId,
    expect: { head: vault.head, files: draft.expectFiles },
    ...(draft.holds.length > 0 ? { holds: draft.holds } : {}),
    ...(pins.length > 0 ? { pins } : {}),
    ...(acknowledging ? { device: deviceAfter } : {}),
  };
  const operation = (result: StoredResult, decidedAtHead: Seq): OperationRecord => ({
    vaultId,
    operationId: op.operationId,
    ...frozen,
    outcome: draft.outcome,
    result,
    decidedAtHead,
  });
  if (draft.entry === null) {
    return {
      transaction: { ...base, operation: operation(draft.result, vault.head) },
      outcome: draft.outcome,
      result: draft.result,
      vaultAfter: vault,
      deviceAfter,
      plain: [],
      hasEntry: false,
      storesContent: relied,
    };
  }
  // Every push and every offer comes through here, so each of their entries names its device.
  const entryDraft: EntryDraft = { ...draft.entry, device: session.device.deviceId };
  const built = buildEntryCommit(entryDraft, vault, op.operationId, session.epoch, ctx);
  if (typeof built === "string") return built;
  const { seq, check, vaultAfter, named, plain } = built;
  const result: StoredResult = {
    ...draft.result,
    ...(named === null || draft.result.revision !== undefined || draft.outcome === "conflict-copy"
      ? {}
      : { revision: named.revisionId }),
    position: { seq, check },
  };
  return {
    transaction: {
      ...base,
      ...built.parts,
      operation: operation(result, seq),
    },
    outcome: draft.outcome,
    result,
    vaultAfter,
    deviceAfter,
    plain,
    hasEntry: true,
    storesContent: relied,
  };
}

/** One entry's commit, built once its sequence is known. */
export interface BuiltEntryCommit {
  readonly seq: Seq;
  readonly check: HistoryCheck;
  readonly vaultAfter: Vault;
  /** The revision `resultRevision` names, or null. */
  readonly named: Revision | null;
  readonly plain: readonly PendingPlainChange[];
  /** The transaction fields that record the entry. */
  readonly parts: Required<
    Pick<CommitTransaction, "vaultUpdate" | "entry" | "revisions" | "files" | "position">
  > &
    Pick<CommitTransaction, "pendingPlain">;
}

/**
 * Assigns the next sequence to an entry draft and builds its revisions, entry, chain value and plain
 * changes, for whichever lane input decided it (FR-007, FR-038). `exhausted` when no sequence is
 * left (rule N6), `not-representable` when a supported version cannot carry the entry.
 */
export function buildEntryCommit(
  entryDraft: EntryDraft,
  vault: Vault,
  operationId: OperationId,
  epoch: EpochId,
  ctx: StepContext,
): BuiltEntryCommit | "exhausted" | "not-representable" {
  const vaultId = vault.vaultId;
  const assigned = assignSequence(vault);
  if (assigned.kind === "exhausted") return "exhausted";
  const seq = assigned.seq;
  const built = buildRevisions(entryDraft.revisions, seq);
  const members: JournalMember[] = entryDraft.members.map((member, index) => {
    const revision = built[index]?.revision as Revision;
    return {
      fileId: revision.fileId,
      revisionId: revision.revisionId,
      fromPath: member.fromPath,
      toPath: member.toPath,
    };
  });
  const revisions = built.map((b) => b.revision);
  const entry = buildEntry({
    vault: vaultId,
    seq,
    kind: entryDraft.kind,
    operationId,
    revisions,
    members,
    fileId: entryDraft.fileId,
    autoMerged: entryDraft.autoMerged ?? false,
    holdId: entryDraft.holdId ?? null,
    device: entryDraft.device ?? null,
  });
  const shown = presentable(entry, revisions, epoch);
  const { seq: _drop, ...draftEntry } = shown;
  // FR-090: every supported version must be able to carry the entry, or the operation adds none.
  if (!representableAtEvery(ctx.config.versions, draftEntry)) return "not-representable";
  const check = nextCheck(vault.headCheck, shown);
  const vaultAfter: Vault = {
    vaultId,
    nextSeq: assigned.nextSeq,
    head: seq,
    headCheck: check,
    entryCount: toSafeCount(vault.entryCount + 1),
  };
  const named =
    entryDraft.resultRevision === null ? null : (revisions[entryDraft.resultRevision] ?? null);
  const plain: PendingPlainChange[] = entryDraft.plain.map((change) => ({
    ...change,
    vaultId,
    seq,
    state: "pending",
    preservedDiskHashes: [],
  }));
  return {
    seq,
    check,
    vaultAfter,
    named,
    plain,
    parts: {
      vaultUpdate: {
        nextSeq: vaultAfter.nextSeq,
        head: vaultAfter.head,
        headCheck: vaultAfter.headCheck,
        entryCount: vaultAfter.entryCount,
      },
      entry,
      revisions,
      files: lastRecordPerFile(built),
      position: positionRecord(vaultId, seq, check),
      ...(plain.length > 0 ? { pendingPlain: plain } : {}),
    },
  };
}

/**
 * Builds an entry's revisions at one sequence. A later revision of a file already built continues
 * from it, so a `merged` outcome's two revisions take consecutive ordinals and the second has the
 * first as a parent (data-model 2.5, FR-003).
 */
function buildRevisions(
  inputs: readonly Omit<RevisionInput, "seq">[],
  seq: Seq,
): ReturnType<typeof buildRevision>[] {
  const out: ReturnType<typeof buildRevision>[] = [];
  for (const input of inputs) {
    const earlier = out.findLast((b) => b.revision.fileId === input.fileId);
    out.push(
      buildRevision(
        earlier === undefined
          ? { ...input, seq }
          : { ...input, seq, before: earlier.file, latest: earlier.revision },
      ),
    );
  }
  return out;
}

/** One file record per file: the one its last revision in the entry leaves. */
function lastRecordPerFile(built: readonly ReturnType<typeof buildRevision>[]): File[] {
  const out: File[] = [];
  for (const { file } of built) {
    const at = out.findIndex((known) => known.fileId === file.fileId);
    if (at === -1) out.push(file);
    else out[at] = file;
  }
  return out;
}

// The job.

function opAt(job: PushJob): LaneOperation {
  return job.operations[job.index] as LaneOperation;
}

function beginOperation(
  job: PushJob,
  ctx: StepContext,
  prefix: readonly PlannedServerEffect[] = [],
): Advance<PushJob> {
  if (job.index >= job.operations.length) return answer(job, ctx, prefix);
  const op = opAt(job);
  const fresh: PushJob = {
    ...job,
    gathered: NOTHING_GATHERED,
    inFlight: null,
    plain: null,
    pendingCopy: null,
  };
  if (job.exhausted) {
    return nextOperation(
      fresh,
      {
        operationId: op.operationId,
        outcome: "retry-later",
        reason: RETRY_REASONS.sequenceExhausted,
      },
      ctx,
      prefix,
    );
  }
  const query = firstQuery(job.session.audience.vault, op, ctx.config.paths);
  return { job: { ...fresh, stage: "facts-1" }, plan: [...prefix, readEffect(query)] };
}

function nextOperation(
  job: PushJob,
  result: OperationResult,
  ctx: StepContext,
  prefix: readonly PlannedServerEffect[] = [],
): Advance<PushJob> {
  return beginOperation(
    { ...job, index: job.index + 1, results: [...job.results, result], attempts: 0 },
    ctx,
    prefix,
  );
}

function answer(
  job: PushJob,
  ctx: StepContext,
  prefix: readonly PlannedServerEffect[],
): Advance<PushJob> {
  const { session } = job;
  const port = ctx.config.cryptoPort;
  const common = {
    ...stamp(port, session.to, session.epoch, true),
    results: [...job.results],
    seen: position(port, session.audience, session.epoch, {
      seq: session.vault.head,
      check: session.vault.headCheck,
    }),
  };
  const response: PushResponse | OfferResponse =
    job.answers === "offer-result"
      ? { ...common, kind: "offer-result" }
      : { ...common, kind: "push-result" };
  return finished([...prefix, sendEffect(session.to.connection, response)], {
    retryPlainFiles: job.retry,
  });
}

/**
 * Starts the pipeline for an accepted push (FR-021), or for an accepted offer request, whose
 * offers are decided the same way, in listed order and independently (FR-069).
 */
export function startPush(
  session: Session,
  operations: readonly LaneOperation[],
  ctx: StepContext,
  answers: LaneAnswer = "push-result",
): Advance<PushJob> {
  return beginOperation(
    {
      session,
      answers,
      operations,
      index: 0,
      results: [],
      stage: "facts-1",
      gathered: NOTHING_GATHERED,
      attempts: 0,
      inFlight: null,
      plain: null,
      retry: false,
      exhausted: false,
      pendingCopy: null,
    },
    ctx,
  );
}

function act(job: PushJob, ctx: StepContext): Advance<PushJob> {
  const op = opAt(job);
  const next = decideOperation({ op, job, ctx });
  switch (next.kind) {
    case "answer":
      return nextOperation(job, next.result, ctx, next.alerts.map(alertEffect));
    case "read":
      return {
        job: { ...job, stage: next.stage, pendingCopy: next.copyRevision ?? job.pendingCopy },
        plan: [readEffect(next.query)],
      };
    case "guard":
      return {
        job: { ...job, stage: "guard" },
        plan: [{ kind: "consult-guard", request: next.request }],
      };
    case "ask":
      return { job: { ...job, stage: next.stage }, plan: [next.effect] };
    case "draft":
      return commitDraft(job, next.draft, ctx);
    default:
      return next satisfies never;
  }
}

/** The hashes in `wanted` the first read did not find held, each once, in order (FR-025). */
function missingOf(first: OpFacts, wanted: readonly ContentHash[]): ContentHash[] {
  const out: ContentHash[] = [];
  for (const hash of wanted) {
    if (!first.heldHashes.includes(hash) && !out.includes(hash)) out.push(hash);
  }
  return out;
}

function commitDraft(job: PushJob, draft: Draft, ctx: StepContext): Advance<PushJob> {
  const op = opAt(job);
  const first = job.gathered.first as OpFacts;
  const vault = job.session.audience.vault;
  const missing = missingOf(first, draft.storesContent);
  if (missing.length > 0) {
    const result: OperationResult = {
      operationId: op.operationId,
      outcome: "content-missing",
      missingContent: missing,
    };
    return nextOperation(job, result, ctx);
  }
  if (draft.storesContent.length > 0 && first.quotaReached) {
    const result: OperationResult = {
      operationId: op.operationId,
      outcome: "retry-later",
      reason: RETRY_REASONS.quota,
    };
    return nextOperation(job, result, ctx, [alertEffect({ kind: "quota", vault })]);
  }
  const assembled = assemble(draft, job, op, ctx);
  if (assembled === "not-representable") {
    return commitDraft(
      job,
      {
        ...draft,
        outcome: "not-representable",
        result: { reason: "previous-version" },
        entry: null,
        storesContent: [],
      },
      ctx,
    );
  }
  if (assembled === "exhausted") return exhaust(job, ctx);
  return {
    job: { ...job, stage: "commit", inFlight: { assembled } },
    plan: [{ kind: "commit", transaction: assembled.transaction }],
  };
}

/** Rule N6: assign nothing, hold sync with `sequence-exhausted`, and alert the owner. */
function exhaust(job: PushJob, ctx: StepContext): Advance<PushJob> {
  const { session } = job;
  const vault = { vaultId: session.audience.vault, head: session.vault.head };
  return {
    job: { ...job, stage: "holding", exhausted: true },
    plan: beginHold(vault, session.meta, "sequence-exhausted", ctx),
    hold: "sequence-exhausted",
  };
}

function afterCommit(job: PushJob, receipt: unknown, ctx: StepContext): Advance<PushJob> {
  const op = opAt(job);
  const assembled = (job.inFlight as InFlight).assembled;
  if (receipt === "precondition-failed") {
    const attempts = job.attempts + 1;
    if (attempts >= MAX_COMMIT_ATTEMPTS) {
      const result: OperationResult = {
        operationId: op.operationId,
        outcome: "retry-later",
        reason: RETRY_REASONS.recheckExhausted,
      };
      const alert = alertEffect({
        kind: "commit-recheck-exhausted",
        vault: job.session.audience.vault,
        operationId: op.operationId,
      });
      return nextOperation(job, result, ctx, [alert]);
    }
    // FR-124: read the facts again and decide again.
    return beginOperation({ ...job, attempts }, ctx);
  }
  if (receipt === "content-gone") {
    const stored = assembled.storesContent;
    const fallback = assembled.plain[0]?.contentHash ?? null;
    const result: OperationResult = {
      operationId: op.operationId,
      outcome: "content-missing",
      missingContent: stored.length > 0 ? [...stored] : fallback === null ? [] : [fallback],
    };
    return nextOperation(job, result, ctx);
  }
  // Anything but a receipt is not a commit result this job can trust (rule M7).
  if (typeof receipt !== "object" || receipt === null) return stall(job);
  const { session } = job;
  const updated: PushJob = {
    ...job,
    session: { ...session, vault: assembled.vaultAfter, device: assembled.deviceAfter },
    results: job.results,
  };
  const result = qualify(
    ctx.config.cryptoPort,
    session.audience,
    session.epoch,
    op.operationId,
    assembled.outcome,
    assembled.result,
  );
  if (!assembled.hasEntry) return nextOperation(updated, result, ctx);
  const published = publish(updated, ctx);
  const run = startPlainRun(assembled.plain, false);
  const withResult: PushJob = {
    ...updated,
    results: [...updated.results, result],
    index: updated.index,
  };
  if (run === null) {
    return { job: { ...withResult, stage: "published" }, plan: published };
  }
  return {
    job: { ...withResult, stage: "plain", plain: run.run },
    plan: [...published, ...run.plan],
  };
}

/** Evidence first, then a hint to each live-update connection (FR-102, FR-122). */
function publish(job: PushJob, ctx: StepContext): PlannedServerEffect[] {
  const { session } = job;
  const vault = session.vault;
  const plan: PlannedServerEffect[] = [
    {
      kind: "record-evidence",
      served: {
        epoch: session.epoch,
        vaults: [{ vault: vault.vaultId, head: vault.head, headCheck: vault.headCheck }],
      },
    },
  ];
  plan.push(...hintEffects(ctx, vault.vaultId, session.epoch, vault.head));
  return plan;
}

/** A hint carries only the vault, the epoch and the head (FR-102). */
export function hintEffects(
  ctx: StepContext,
  vault: VaultId,
  epoch: EpochId,
  head: Seq,
): PlannedServerEffect[] {
  const route = ctx.config.liveUpdateConnection;
  if (route === undefined) return [];
  return ctx.liveDevices(vault).map((device) => ({
    kind: "send",
    message: {
      to: "live-update",
      connection: route(device),
      hint: { kind: "hint", vault, epoch, head },
    },
  }));
}

export function isOpFacts(value: unknown): value is { facts: OpFacts } {
  if (typeof value !== "object" || value === null) return false;
  const facts = (value as { facts?: unknown }).facts as Partial<OpFacts> | undefined;
  return (
    typeof facts === "object" &&
    facts !== null &&
    Array.isArray(facts.revisions) &&
    Array.isArray(facts.liveFiles) &&
    Array.isArray(facts.heldHashes) &&
    Array.isArray(facts.files) &&
    Array.isArray(facts.heldSizes)
  );
}

/** Takes the result of the job's last planned effect. */
export function advancePush(
  job: PushJob,
  effect: string,
  value: unknown,
  ctx: StepContext,
): Advance<PushJob> {
  switch (job.stage) {
    case "facts-1": {
      if (effect !== "read-op-facts" || !isOpFacts(value)) return stall(job);
      const first = value.facts;
      const gathered: Gathered = { ...job.gathered, first };
      const op = opAt(job);
      if (first.operation !== null) return act({ ...job, gathered }, ctx);
      const query = secondQuery(job.session.audience.vault, op, first);
      if (query.revisions.length === 0 && query.paths.length === 0) {
        return act({ ...job, gathered }, ctx);
      }
      return { job: { ...job, gathered, stage: "facts-2" }, plan: [readEffect(query)] };
    }
    case "facts-2":
      if (effect !== "read-op-facts" || !isOpFacts(value)) return stall(job);
      return act({ ...job, gathered: { ...job.gathered, second: value.facts } }, ctx);
    case "copy-paths": {
      if (effect !== "read-op-facts" || !isOpFacts(value)) return stall(job);
      const facts = value.facts;
      const op = opAt(job);
      const original = copyOriginal(job, op);
      const asked = job.pendingCopy;
      if (asked === null) return stall(job);
      const path = original === null ? null : chooseCopyPath(ctx, original, asked, facts);
      const copy = { revisionId: asked, path };
      return act({ ...job, pendingCopy: null, gathered: { ...job.gathered, copy } }, ctx);
    }
    case "guard": {
      if (effect !== "consult-guard" || !isGuardAnswer(value)) return stall(job);
      return act({ ...job, gathered: { ...job.gathered, guard: value } }, ctx);
    }
    case "mergeability": {
      if (effect !== "validate-merge" || (value !== "mergeable" && value !== "opaque")) {
        return stall(job);
      }
      return act({ ...job, gathered: { ...job.gathered, mergeability: value } }, ctx);
    }
    case "merge-content": {
      if (effect !== "read-content" || !(value instanceof Uint8Array)) return stall(job);
      return act({ ...job, gathered: { ...job.gathered, merged: value } }, ctx);
    }
    case "validation": {
      if (effect !== "validate-merge" || !isValidation(value)) return stall(job);
      return act({ ...job, gathered: { ...job.gathered, validation: value } }, ctx);
    }
    case "commit":
      if (effect !== "commit") return stall(job);
      return afterCommit(job, value, ctx);
    case "published":
      return nextAfterPublish(job, ctx, []);
    case "plain": {
      if (effect !== "apply-plain-file" || job.plain === null || !isPlainFileResult(value)) {
        return stall(job);
      }
      const step = onPlainResult(job.plain, value as never);
      if (step.run !== null) return { job: { ...job, plain: step.run }, plan: step.plan };
      return nextAfterPublish(
        { ...job, retry: job.retry || step.retry, plain: null },
        ctx,
        step.plan,
      );
    }
    case "holding": {
      const op = opAt(job);
      const result: OperationResult = {
        operationId: op.operationId,
        outcome: "retry-later",
        reason: RETRY_REASONS.sequenceExhausted,
      };
      return nextOperation(job, result, ctx);
    }
    default:
      return job.stage satisfies never;
  }
}

/** The result of the operation whose plain steps just ended is already in `results`. */
function nextAfterPublish(
  job: PushJob,
  ctx: StepContext,
  prefix: readonly PlannedServerEffect[],
): Advance<PushJob> {
  return beginOperation({ ...job, index: job.index + 1, attempts: 0 }, ctx, prefix);
}

/** An unexpected result stops the job with nothing more planned, which leaves the lane held. */
function stall(job: PushJob): Advance<PushJob> {
  return { job, plan: [] };
}

export function isGuardAnswer(value: unknown): value is GuardAnswer {
  if (typeof value !== "object" || value === null) return false;
  const answer = value as { kind?: unknown; holdId?: unknown };
  return answer.kind === "apply" || (answer.kind === "hold" && typeof answer.holdId === "string");
}

function isValidation(value: unknown): value is ValidationResult {
  if (typeof value !== "object" || value === null) return false;
  const answer = value as { kind?: unknown; reason?: unknown };
  return (
    answer.kind === "accepted" || (answer.kind === "rejected" && typeof answer.reason === "string")
  );
}

/**
 * The path the copy-path candidates were built from: P for a create or an offer, else F's latest
 * path.
 */
function copyOriginal(job: PushJob, op: LaneOperation): VaultPath | null {
  const first = job.gathered.first;
  if (op.kind === "create" || op.kind === "reconcile-offer") return op.path;
  if (
    (op.kind === "edit" || op.kind === "conflict-copy") &&
    first !== null &&
    first.file !== null
  ) {
    const latest = revisionIn([job.gathered.second, first], first.file?.latestRevision);
    return latest?.path ?? first.file?.path ?? null;
  }
  return null;
}

export type { Stage as PushStage };
