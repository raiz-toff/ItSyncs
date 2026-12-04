import {
  type CanonicalKey,
  type ContentHash,
  type EpochId,
  epochIdFromBytes,
  type FileId,
  fileIdFromBytes,
  historyCheckFromBytes,
  holdIdFromBytes,
  lineageIdFromBytes,
  type OperationId,
  operationIdFromBytes,
  type RevisionId,
  revisionIdFromBytes,
  type Seq,
  sha256,
  sha256ContentHash,
  toByteSize,
  toCounter,
  toSafeCount,
  toSeq,
  utf8Encode,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import type {
  CommitTransaction,
  PendingPlainChange,
  Revision,
  ServerStore,
} from "@obsidockd/server-core";

export const VAULT: VaultId = "vault-one";
export const DEVICE = "device-one";
export const EPOCH: EpochId = epochIdFromBytes(new Uint8Array(16).fill(7));

export const text = (value: string): Uint8Array => utf8Encode(value);
export const at = (value: string): VaultPath => value as VaultPath;

/** Sixteen bytes that differ for every number. */
export function idBytes(tag: number, value: bigint): Uint8Array {
  const bytes = new Uint8Array(16).fill(tag);
  for (let i = 0, rest = value; i < 8; i++, rest >>= 8n) bytes[i] = Number(rest & 255n);
  return bytes;
}

export const checkOf = (seq: Seq) => historyCheckFromBytes(sha256(text(`check-${seq}`)));
export const holdOf = (seq: Seq) => holdIdFromBytes(idBytes(10, seq));
export const lineageOf = (seq: Seq) => lineageIdFromBytes(idBytes(6, seq));

export function openVault(store: ServerStore, vault: VaultId = VAULT): void {
  const seq = toSeq(0n);
  store.commit({
    vault,
    expect: { head: seq, files: [] },
    vaultUpdate: {
      nextSeq: toSeq(1n),
      head: seq,
      headCheck: checkOf(seq),
      entryCount: toSafeCount(0),
    },
    position: { vaultId: vault, seq, check: checkOf(seq) },
  });
}

export function putContent(store: ServerStore, bytes: Uint8Array, vault = VAULT): ContentHash {
  const hash = sha256ContentHash(bytes);
  const size = toByteSize(bytes.length);
  store.storeContent({ vault, hash, size, source: { kind: "bytes", bytes } });
  return hash;
}

/** The revisions live now, by path. Each store here answers synchronously. */
export function liveFiles(store: ServerStore, vault = VAULT): Map<VaultPath, Revision> {
  const out = new Map<VaultPath, Revision>();
  const position = headOf(store, vault);
  let pageToken: string | null = null;
  do {
    const page = store.readStateAt({
      vault,
      position,
      pageToken,
      pageSize: toSafeCount(500),
    }) as Awaited<ReturnType<ServerStore["readStateAt"]>>;
    for (const { revision } of page.files) out.set(revision.path, revision);
    pageToken = page.nextPageToken;
  } while (pageToken !== null);
  return out;
}

export function headOf(store: ServerStore, vault = VAULT): Seq {
  const boot = store.loadBoot() as Awaited<ReturnType<ServerStore["loadBoot"]>>;
  return boot.vaults.find((known) => known.vaultId === vault)?.head ?? toSeq(0n);
}

/** One file's change in a transaction. `to` is null for a delete. */
export interface FileChange {
  readonly before: Revision | null;
  readonly to: VaultPath | null;
  readonly hash: ContentHash;
  readonly size: number;
}

/**
 * A whole transaction at the next sequence. Beside the file records it carries a device, a lineage
 * and a hold named by the sequence, so that a commit which landed in part can be told.
 */
export function transactionFor(
  store: ServerStore,
  changes: readonly FileChange[],
  operationId: OperationId,
  vault = VAULT,
): CommitTransaction {
  const head = headOf(store, vault);
  const seq = toSeq(head + 1n);
  const check = checkOf(seq);
  const built = changes.map(({ before, to, hash, size }, index) => {
    const moved = before !== null && to !== null && before.path !== to;
    const edited = before?.contentHash !== hash || to === null;
    const path = to ?? (before?.path as VaultPath);
    const revisionId: RevisionId = revisionIdFromBytes(idBytes(2, seq * 1000n + BigInt(index)));
    const fileId: FileId =
      before?.fileId ?? fileIdFromBytes(idBytes(1, seq * 1000n + BigInt(index)));
    const made: Revision["changes"][number][] = [];
    if (edited) made.push("content");
    if (before === null || moved) made.push("path");
    const revision: Revision = {
      revisionId,
      fileId,
      parents: before === null ? [] : [before.revisionId],
      contentHash: hash,
      size: toByteSize(size),
      path,
      canonicalKey: keyOf(path),
      state: to === null ? "deleted" : "live",
      changes: made,
      origin: "device",
      operationId,
      seq,
      fileOrdinal: toSafeCount((before?.fileOrdinal ?? 0) + 1),
      role: "current",
      envelope: null,
    };
    const change: PendingPlainChange = {
      vaultId: vault,
      seq,
      fileId,
      ordinal: toSafeCount(index),
      action: to === null ? "remove" : moved ? "move" : "write",
      fromPath: to === null || moved ? (before as Revision).path : null,
      toPath: to,
      contentHash: to === null ? null : hash,
      state: "pending",
      preservedDiskHashes: [],
    };
    return { before, revision, change };
  });
  const folder = built.length > 1;
  return {
    vault,
    expect: {
      head,
      files: built.map(({ before, revision }) => ({
        file: revision.fileId,
        latestRevision: before?.revisionId ?? "absent",
      })),
    },
    vaultUpdate: {
      nextSeq: toSeq(seq + 1n),
      head: seq,
      headCheck: check,
      entryCount: toSafeCount(Number(seq)),
    },
    entry: {
      vaultId: vault,
      seq,
      kind: folder ? "folder-move" : kindOf(built[0]?.revision as Revision),
      fileId: null,
      revisions: built.map(({ revision }) => revision.revisionId),
      members: folder
        ? built.map(({ before, revision }) => ({
            fileId: revision.fileId,
            revisionId: revision.revisionId,
            fromPath: before?.path ?? revision.path,
            toPath: revision.path,
          }))
        : [],
      operationId,
      autoMerged: false,
      holdId: null,
      device: null,
      envelope: null,
    },
    revisions: built.map(({ revision }) => revision),
    files: built.map(({ revision }) => ({
      fileId: revision.fileId,
      vaultId: vault,
      path: revision.path,
      canonicalKey: revision.canonicalKey,
      state: revision.state,
      latestRevision: revision.revisionId,
      latestContentRevision: revision.revisionId,
      latestPathRevision: revision.revisionId,
      conflictCopyOf: null,
      lastAppliedRevision: null,
    })),
    position: { vaultId: vault, seq, check },
    operation: {
      vaultId: vault,
      operationId,
      kind: "edit",
      target: null,
      base: null,
      contentHash: null,
      outcome: "committed",
      result: {},
      decidedAtHead: seq,
    },
    pendingPlain: built.map(({ change }) => change),
    device: {
      deviceId: DEVICE,
      vaultId: vault,
      currentLineage: lineageOf(seq),
      lastCounter: toCounter(seq),
      lastRequestDigest: null,
      lastDeclaredCursor: seq,
      reconcileOpen: false,
      cursorAdvancedAt: null,
      lastAckAt: null,
      report: null,
      lastContactAt: null,
      lastRejection: null,
      flags: [],
    },
    lineages: [{ lineage: lineageOf(seq), deviceId: DEVICE, epoch: EPOCH, status: "current" }],
    holds: [
      {
        holdId: holdOf(seq),
        vaultId: vault,
        fileId: built[0]?.revision.fileId as FileId,
        base: built[0]?.revision.revisionId as RevisionId,
        operationId,
        deviceId: DEVICE,
        state: "pending",
      },
    ],
  };
}

function kindOf(revision: Revision): "create" | "edit" | "move" | "delete" {
  if (revision.state === "deleted") return "delete";
  if (revision.fileOrdinal === 1) return "create";
  return revision.changes.includes("path") ? "move" : "edit";
}

let keyOf = (path: VaultPath): CanonicalKey => path as unknown as CanonicalKey;

/** The key every later transaction gives a path. Until this is called, a path is its own key. */
export function keysBy(make: (path: string) => string): void {
  keyOf = (path) => make(path) as CanonicalKey;
}

let operations = 0n;
export const nextOperation = (): OperationId => operationIdFromBytes(idBytes(4, ++operations));

/** Stores the content and commits one file's change. Returns the revision. */
export function commitFile(
  store: ServerStore,
  path: string,
  bytes: Uint8Array | null,
  before: Revision | null = null,
  extra: Partial<CommitTransaction> = {},
): Revision {
  const hash = bytes === null ? (before as Revision).contentHash : putContent(store, bytes);
  const size = bytes === null ? (before as Revision).size : bytes.length;
  const to = bytes === null ? null : at(path);
  const transaction = transactionFor(store, [{ before, to, hash, size }], nextOperation());
  const result = store.commit({ ...transaction, ...extra });
  if (typeof result !== "object") throw new Error(`the commit was refused: ${String(result)}`);
  return (transaction.revisions as readonly Revision[])[0] as Revision;
}

/** Applies every pending change until none is left, and returns what the last round answered. */
export function settle(store: ServerStore, vault = VAULT): void {
  for (let round = 0; round < 64; round++) {
    const pending = store.readPending(vault) as readonly PendingPlainChange[];
    if (pending.length === 0) return;
    for (const step of pending) store.applyPlainFile(step);
  }
  throw new Error("pending changes never finished");
}
