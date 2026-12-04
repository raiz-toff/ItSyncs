/** Small steps for hand-built ledger histories of device A (the world of `invariant-fixtures.ts`). */
import type { ContentHash, FileId, Seq, VaultPath } from "@obsidockd/protocol";
import { A, C1, E1, op, rev, type World } from "./invariant-fixtures.js";

export const REPORTED = "G5:unexplained-revision";

export const clauses = (w: World): string[] => w.ledger.identity.findings.map((f) => f.clause);

/** The server file is linked into the family of the logical file `of` is linked to. */
export function inFamily(w: World, of: FileId, made: FileId): boolean {
  const logical = w.ledger.identity.linkOf(of);
  return logical !== null && w.ledger.identity.familyOf(logical).has(made);
}

export function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

export function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

export function save(
  w: World,
  path: VaultPath,
  contentHash: ContentHash,
  from: ContentHash | null,
): void {
  w.ledger.recordUserSave({
    device: A,
    path,
    contentHash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

export function read(w: World, path: VaultPath, contentHash: ContentHash): void {
  w.ledger.recordVaultRead({ device: A, path, contentHash });
}

export function userMove(w: World, from: VaultPath, to: VaultPath, leaves = false): void {
  w.ledger.recordUserMove({ device: A, fromPath: from, toPath: to, leavesSyncedSet: leaves });
}

/** The device durably queues a create at a path, or an edit of a server file. */
export function queue(
  w: World,
  id: string,
  target: { readonly path: VaultPath } | { readonly file: FileId },
  contentHash: ContentHash,
): void {
  w.ledger.recordEditRecorded({ device: A, operationId: op(id), contentHash, target });
}

export function sendCreate(w: World, id: string, path: VaultPath, contentHash: ContentHash): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "create",
    file: null,
    path,
    base: null,
    contentHash,
  });
}

export function sendOffer(
  w: World,
  id: string,
  path: VaultPath,
  contentHash: ContentHash,
  fromQueuedOperation: boolean,
): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "reconcile-offer",
    file: null,
    path,
    base: null,
    contentHash,
    fromQueuedOperation,
  });
}

export function sendEdit(w: World, id: string, file: FileId, contentHash: ContentHash): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "edit",
    file,
    path: null,
    base: rev("R1"),
    contentHash,
  });
}

/** The server commits the create or the offer `id` as the new file `made`. */
export function commitsNew(
  w: World,
  id: string,
  path: VaultPath,
  hash: ContentHash,
  made: FileId,
): void {
  w.commit({ op: id, rev: `R-${id}`, kind: "create", hash, file: made, path });
}

/** A web change of an existing file, which the harness made. */
export function webChange(
  w: World,
  name: string,
  kind: "move" | "delete" | "revival" | "create",
  file: FileId,
  path: VaultPath,
  hash: ContentHash = C1,
): void {
  const state = kind === "delete" ? "deleted" : "live";
  w.commit({ op: `O-${name}`, rev: name, kind, hash, file, path, state, origin: "web" });
}

/** A response gives the device that revision of the file, at that path, as a pulled entry. */
export function delivered(
  w: World,
  name: string,
  kind: "move" | "delete" | "revival" | "create" | "conflict-copy",
  file: FileId,
  path: VaultPath,
): void {
  w.ledger.recordEntryDelivered({
    device: A,
    epoch: E1,
    seq: 100n as Seq,
    kind,
    file,
    revision: rev(name),
    path,
  });
  if (kind !== "delete") w.ledger.recordDelivery({ device: A, file, revision: rev(name), path });
}

/** The server commits operation `id` of device A as conflict copy `copy` of `original`. */
export function commitsCopy(
  w: World,
  id: string,
  path: VaultPath,
  contentHash: ContentHash,
  copy: FileId,
  original: FileId,
): void {
  w.commit({
    op: id,
    rev: `R-${id}`,
    kind: "conflict-copy",
    hash: contentHash,
    file: copy,
    path,
    conflictCopyOf: original,
  });
  w.acknowledge(A, id, "conflict-copy", rev(`R-${id}`), contentHash);
}
