/**
 * The version-neutral journal entry that a `VersionCodec` presents and that the history check
 * digests. It carries each revision in full, because presenting an entry needs a revision's hash,
 * size, path, state, changes and role, and the digest needs its parents and origin.
 *
 * The stored record of data-model section 2.6 holds revision identifiers only and lives in
 * `server-core`. The two are different shapes of one entry.
 */
import type {
  ContentHash,
  EpochId,
  FileId,
  HoldId,
  OperationId,
  RevisionId,
  VaultPath,
} from "./ids.js";
import type { ByteSize, Seq } from "./numbers.js";

export const JOURNAL_ENTRY_KINDS = [
  "create",
  "edit",
  "merge",
  "conflict-copy",
  "revival",
  "move",
  "folder-move",
  "delete",
  "conflict-note",
  "hold-resolved",
  "restore",
  "server-disk",
] as const;
export type JournalEntryKind = (typeof JOURNAL_ENTRY_KINDS)[number];

export const REVISION_ORIGINS = ["device", "server-disk", "web", "api", "restore"] as const;
export type RevisionOrigin = (typeof REVISION_ORIGINS)[number];

export const REVISION_ROLES = ["current", "device-version", "merged"] as const;
export type RevisionRole = (typeof REVISION_ROLES)[number];

export const REVISION_STATES = ["live", "deleted"] as const;
export type RevisionState = (typeof REVISION_STATES)[number];

export const REVISION_CHANGES = ["content", "path"] as const;
export type RevisionChange = (typeof REVISION_CHANGES)[number];

export interface EntryRevision {
  readonly revisionId: RevisionId;
  readonly file: FileId;
  readonly parents: readonly RevisionId[];
  readonly contentHash: ContentHash;
  readonly size: ByteSize;
  readonly path: VaultPath;
  readonly state: RevisionState;
  readonly changes: readonly RevisionChange[];
  readonly origin: RevisionOrigin;
  readonly role: RevisionRole;
}

export interface EntryMember {
  readonly file: FileId;
  readonly revision: RevisionId;
  readonly fromPath: VaultPath;
  readonly toPath: VaultPath;
}

export interface JournalEntry {
  /** The epoch of the response that will carry the entry. Every revision reference takes it (A3). */
  readonly epoch: EpochId;
  readonly seq: Seq;
  readonly kind: JournalEntryKind;
  /** Set on `conflict-note` and `hold-resolved` entries. */
  readonly file: FileId | null;
  readonly revisions: readonly EntryRevision[];
  readonly members: readonly EntryMember[];
  readonly operationId: OperationId;
  readonly autoMerged: boolean;
  readonly holdId: HoldId | null;
  /** Reserved (FR-092). Always empty. */
  readonly envelope: null;
}

/** An entry whose sequence the server has not assigned yet (`VersionCodec.canRepresent`). */
export type JournalEntryDraft = Omit<JournalEntry, "seq">;
