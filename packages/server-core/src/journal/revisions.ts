/**
 * Revision building (FR-001, FR-003 to FR-006, data-model sections 2.4 to 2.6).
 *
 * A file's revisions form a line ordered by `fileOrdinal`, never by `seq` (data-model 2.5). Every
 * identifier comes from `env.random`, so none is derived from state a restore could roll back
 * (FR-001, FR-004).
 */
import {
  type ByteSize,
  type CanonicalKey,
  type ContentHash,
  type DeviceId,
  type EpochId,
  type FileId,
  fileIdFromBytes,
  type HoldId,
  holdIdFromBytes,
  type JournalEntryKind,
  type OperationId,
  operationIdFromBytes,
  type JournalEntry as PresentableEntry,
  type RevisionChange,
  type RevisionId,
  type RevisionOrigin,
  type RevisionRole,
  type RevisionState,
  revisionIdFromBytes,
  type Seq,
  toSafeCount,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import type { File, JournalEntry, JournalMember, Revision } from "../ports/index.js";

export type Random = (bytes: number) => Uint8Array;

export function newFileId(random: Random): FileId {
  return fileIdFromBytes(random(16));
}

export function newRevisionId(random: Random): RevisionId {
  return revisionIdFromBytes(random(16));
}

export function newHoldId(random: Random): HoldId {
  return holdIdFromBytes(random(16));
}

/** For a server-origin change, which has no device operation ID (data-model 2.5). */
export function newOperationId(random: Random): OperationId {
  return operationIdFromBytes(random(16));
}

/** True when `revision` is a revision of `file`, so a base can be decided against it (Tables E, M, V, B, D row 1). */
export function inLineage(file: File | null, revision: Revision | null): boolean {
  return file !== null && revision !== null && revision.fileId === file.fileId;
}

/** "Follows" in Tables E, M and V: a later revision of the same file, by `fileOrdinal`. */
export function follows(later: Revision, earlier: Revision): boolean {
  return later.fileId === earlier.fileId && later.fileOrdinal > earlier.fileOrdinal;
}

export function byFileOrdinal(a: Revision, b: Revision): number {
  return a.fileOrdinal - b.fileOrdinal;
}

export function changesContent(revision: Pick<Revision, "changes">): boolean {
  return revision.changes.includes("content");
}

export function changesPath(revision: Pick<Revision, "changes">): boolean {
  return revision.changes.includes("path");
}

export interface RevisionInput {
  readonly vault: VaultId;
  /** The file before this revision, or null for a new file. */
  readonly before: File | null;
  /** The file's latest revision before this one, which sets the ordinal and is always a parent (FR-003). */
  readonly latest: Revision | null;
  readonly revisionId: RevisionId;
  readonly fileId: FileId;
  readonly path: VaultPath;
  readonly canonicalKey: CanonicalKey;
  readonly contentHash: ContentHash;
  readonly size: ByteSize;
  readonly state: RevisionState;
  readonly changes: readonly RevisionChange[];
  readonly origin: RevisionOrigin;
  readonly operationId: OperationId;
  readonly seq: Seq;
  readonly role?: RevisionRole;
  /** The base the operation named, which is also a parent (FR-003). */
  readonly base: RevisionId | null;
  /** Set on a new conflict copy (FR-030). */
  readonly conflictCopyOf?: File["conflictCopyOf"];
}

export interface BuiltRevision {
  readonly revision: Revision;
  /** The file record after the revision, with `latest*` kept up (FR-006). */
  readonly file: File;
}

function parentsOf(latest: Revision | null, base: RevisionId | null): RevisionId[] {
  const parents: RevisionId[] = [];
  if (latest !== null) parents.push(latest.revisionId);
  if (base !== null && !parents.includes(base)) parents.push(base);
  return parents;
}

/**
 * Builds one revision and the file record it leaves. Throws `RangeError` when the inputs disagree,
 * because that is a programming mistake, never a device's.
 */
export function buildRevision(input: RevisionInput): BuiltRevision {
  const { before, latest } = input;
  if (before !== null && before.fileId !== input.fileId) {
    throw new RangeError("a revision belongs to the file it updates");
  }
  if (latest !== null && latest.fileId !== input.fileId) {
    throw new RangeError("a file's latest revision belongs to that file");
  }
  if (input.changes.length === 0) throw new RangeError("a revision changes content, path or both");
  const content = input.changes.includes("content");
  const path = input.changes.includes("path");
  const revision: Revision = {
    revisionId: input.revisionId,
    fileId: input.fileId,
    parents: parentsOf(latest, input.base),
    contentHash: input.contentHash,
    size: input.size,
    path: input.path,
    canonicalKey: input.canonicalKey,
    state: input.state,
    changes: [...input.changes],
    origin: input.origin,
    operationId: input.operationId,
    seq: input.seq,
    fileOrdinal: toSafeCount((latest?.fileOrdinal ?? 0) + 1),
    role: input.role ?? "current",
    envelope: null,
  };
  const file: File = {
    fileId: input.fileId,
    vaultId: input.vault,
    path: input.path,
    canonicalKey: input.canonicalKey,
    state: input.state,
    latestRevision: input.revisionId,
    latestContentRevision:
      content || before === null ? input.revisionId : before.latestContentRevision,
    latestPathRevision: path || before === null ? input.revisionId : before.latestPathRevision,
    conflictCopyOf: input.conflictCopyOf ?? before?.conflictCopyOf ?? null,
    lastAppliedRevision: before?.lastAppliedRevision ?? null,
  };
  return { revision, file };
}

export interface EntryInput {
  readonly vault: VaultId;
  readonly seq: Seq;
  readonly kind: JournalEntryKind;
  readonly operationId: OperationId;
  readonly revisions: readonly Revision[];
  readonly members?: readonly JournalMember[];
  /** Set on `conflict-note` and `hold-resolved` entries (FR-036). */
  readonly fileId?: FileId | null;
  readonly autoMerged?: boolean;
  readonly holdId?: HoldId | null;
  /** The device that made the change. A served entry never carries it (data-model 2.6). */
  readonly device?: DeviceId | null;
}

/** The stored entry. It names every revision committed with it (ServerStore rule 23). */
export function buildEntry(input: EntryInput): JournalEntry {
  return {
    vaultId: input.vault,
    seq: input.seq,
    kind: input.kind,
    fileId: input.fileId ?? null,
    revisions: input.revisions.map((revision) => revision.revisionId),
    members: [...(input.members ?? [])],
    operationId: input.operationId,
    autoMerged: input.autoMerged ?? false,
    holdId: input.holdId ?? null,
    device: input.device ?? null,
    envelope: null,
  };
}

/** The entry with each revision in full, as presenting and the chain's digest need it. */
export function presentable(
  entry: JournalEntry,
  revisions: readonly Revision[],
  epoch: EpochId,
): PresentableEntry {
  const byId = new Map(revisions.map((revision) => [revision.revisionId, revision]));
  return {
    epoch,
    seq: entry.seq,
    kind: entry.kind,
    file: entry.fileId,
    revisions: entry.revisions.map((id) => {
      const revision = byId.get(id);
      if (revision === undefined)
        throw new RangeError("an entry names a revision it does not carry");
      return {
        revisionId: revision.revisionId,
        file: revision.fileId,
        parents: [...revision.parents],
        contentHash: revision.contentHash,
        size: revision.size,
        path: revision.path,
        state: revision.state,
        changes: [...revision.changes],
        origin: revision.origin,
        role: revision.role,
      };
    }),
    members: entry.members.map((member) => ({
      file: member.fileId,
      revision: member.revisionId,
      fromPath: member.fromPath,
      toPath: member.toPath,
    })),
    operationId: entry.operationId,
    autoMerged: entry.autoMerged,
    holdId: entry.holdId,
    envelope: null,
  };
}
