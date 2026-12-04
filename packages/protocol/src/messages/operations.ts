/** Operations (wire-protocol section 4.1). File content never travels inside a push. */
import type { ContentHash, FileId, OperationId, RevisionRef, VaultPath } from "../ids.js";

export interface ContentRef {
  hash: ContentHash;
  size: number;
}

export interface OperationBase {
  operationId: OperationId;
  /** Reserved (FR-092). A non-null value is rejected with `envelope-unsupported`. */
  envelope: null;
}

export interface FolderMoveMember {
  file: FileId;
  base: RevisionRef;
  toPath: VaultPath;
}

export type Operation =
  | (OperationBase & { kind: "create"; path: VaultPath; content: ContentRef })
  | (OperationBase & { kind: "edit"; file: FileId; base: RevisionRef; content: ContentRef })
  | (OperationBase & {
      kind: "merge";
      file: FileId;
      base: RevisionRef;
      deviceVersion: ContentRef;
      merged: ContentRef;
    })
  | (OperationBase & {
      kind: "conflict-copy";
      file: FileId;
      base: RevisionRef;
      content: ContentRef;
    })
  | (OperationBase & { kind: "move"; file: FileId; base: RevisionRef; toPath: VaultPath })
  | (OperationBase & { kind: "folder-move"; members: FolderMoveMember[] })
  | (OperationBase & {
      kind: "delete";
      file: FileId;
      base: RevisionRef;
      movedOutOfSyncedSet: boolean;
    });

export type OperationKind = Operation["kind"];

/** A cold-start operation. It names a path and a content hash and no base revision. */
export interface ReconcileOffer extends OperationBase {
  kind: "reconcile-offer";
  path: VaultPath;
  content: ContentRef;
  fromQueuedOperation: boolean;
}
