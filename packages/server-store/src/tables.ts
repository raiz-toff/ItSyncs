/** Rows to entities and back, and the lookups more than one part of the store makes. */
import {
  type CanonicalKey,
  type ContentHash,
  type FileId,
  genesisCheck,
  type HistoryCheck,
  type RevisionId,
  type Seq,
  toByteSize,
  toSafeCount,
  toSeq,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import type {
  File,
  PendingPlainChange,
  PositionRecord,
  Revision,
  ServerMeta,
  Vault,
} from "@obsidockd/server-core";
import { decodeRecord } from "./codec.js";
import type { Read, Row } from "./database.js";
import { ancestorsOf } from "./names.js";

export function textOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export const isAncestorPath = (ancestor: string, descendant: string): boolean =>
  descendant.startsWith(`${ancestor}/`);

export function pathsConflict(a: string, b: string): boolean {
  return a === b || isAncestorPath(a, b) || isAncestorPath(b, a);
}

export const pathsOf = (change: PendingPlainChange): readonly VaultPath[] =>
  [change.fromPath, change.toPath].filter((path) => path !== null);

/** The path a change takes a file from, when that differs from where it writes. */
export function sourcePathOf(change: PendingPlainChange): VaultPath | null {
  if (change.action === "remove") return change.fromPath ?? change.toPath;
  if (change.fromPath === null || change.fromPath === change.toPath) return null;
  return change.fromPath;
}

/** Changes apply in order of `seq`, then `ordinal` (data-model 2.14). */
export function byApplyOrder(a: PendingPlainChange, b: PendingPlainChange): number {
  if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1;
  return a.ordinal - b.ordinal || textOrder(a.fileId, b.fileId);
}

export const changeKey = (change: PendingPlainChange): string =>
  [change.vaultId, change.seq, change.ordinal, change.fileId].join("\u0000");

export function toFile(row: Row): File {
  return {
    fileId: row.file as FileId,
    vaultId: row.vault as VaultId,
    path: row.path as VaultPath,
    canonicalKey: row.canonical_key as CanonicalKey,
    state: row.state as File["state"],
    latestRevision: row.latest as RevisionId,
    latestContentRevision: row.latest_content as RevisionId,
    latestPathRevision: row.latest_path as RevisionId,
    conflictCopyOf:
      row.copy_of_file === null
        ? null
        : {
            fileId: row.copy_of_file as FileId,
            canonicalKey: row.copy_of_key as CanonicalKey,
          },
    lastAppliedRevision: row.last_applied as RevisionId | null,
  };
}

export function toRevision(row: Row): Revision {
  return {
    revisionId: row.revision as RevisionId,
    fileId: row.file as FileId,
    parents: JSON.parse(row.parents as string),
    contentHash: row.hash as ContentHash,
    size: toByteSize(Number(row.size)),
    path: row.path as VaultPath,
    canonicalKey: row.canonical_key as CanonicalKey,
    state: row.state as Revision["state"],
    changes: JSON.parse(row.changes as string),
    origin: row.origin as Revision["origin"],
    operationId: row.operation as Revision["operationId"],
    seq: toSeq(row.seq as bigint),
    fileOrdinal: toSafeCount(Number(row.ordinal)),
    role: row.role as Revision["role"],
    envelope: null,
  };
}

export function toChange(row: Row): PendingPlainChange {
  return {
    vaultId: row.vault as VaultId,
    seq: toSeq(row.seq as bigint),
    fileId: row.file as FileId,
    ordinal: toSafeCount(Number(row.ordinal)),
    action: row.action as PendingPlainChange["action"],
    fromPath: row.from_path as VaultPath | null,
    toPath: row.to_path as VaultPath | null,
    contentHash: row.hash as ContentHash | null,
    state: row.state as PendingPlainChange["state"],
    preservedDiskHashes: JSON.parse(row.preserved as string),
  };
}

export function toVault(row: Row): Vault {
  return {
    vaultId: row.vault as VaultId,
    nextSeq: toSeq(row.next_seq as bigint),
    head: toSeq(row.head as bigint),
    headCheck: row.head_check as HistoryCheck,
    entryCount: toSafeCount(Number(row.entry_count)),
  };
}

export function readMeta(read: Read): ServerMeta {
  const row = read.get("SELECT record FROM server_meta WHERE id = 1");
  if (row === undefined) throw new Error("the journal has no meta record");
  return decodeRecord<ServerMeta>(row.record);
}

export function vaultOf(read: Read, vault: VaultId): Vault | null {
  const row = read.get("SELECT * FROM vaults WHERE vault = ?", vault);
  return row === undefined ? null : toVault(row);
}

export const headOf = (read: Read, vault: VaultId): Seq => vaultOf(read, vault)?.head ?? toSeq(0n);

export function fileOf(read: Read, vault: VaultId, file: FileId): File | null {
  const row = read.get("SELECT * FROM files WHERE vault = ? AND file = ?", vault, file);
  return row === undefined ? null : toFile(row);
}

export function revisionOf(read: Read, vault: VaultId, revision: RevisionId): Revision | null {
  const row = read.get("SELECT * FROM revisions WHERE vault = ? AND revision = ?", vault, revision);
  return row === undefined ? null : toRevision(row);
}

/** The record at a position. A vault still at head 0 has the genesis position (data-model 2.7). */
export function positionOf(read: Read, vault: VaultId, seq: Seq): PositionRecord | null {
  const row = read.get("SELECT check_value FROM positions WHERE vault = ? AND seq = ?", vault, seq);
  if (row !== undefined) return { vaultId: vault, seq, check: row.check_value as HistoryCheck };
  if (seq !== 0n || headOf(read, vault) !== 0n) return null;
  return { vaultId: vault, seq, check: genesisCheck(vault) };
}

const CHANGE_KEY = "vault = ? AND seq = ? AND ordinal = ? AND file = ?";

export function changeOf(read: Read, change: PendingPlainChange): PendingPlainChange | null {
  const row = read.get(
    `SELECT * FROM plain_changes WHERE ${CHANGE_KEY}`,
    change.vaultId,
    change.seq,
    change.ordinal,
    change.fileId,
  );
  return row === undefined ? null : toChange(row);
}

/**
 * The vault's changes still to apply, in apply order. The index holds every pending one, and to name it
 * keeps SQLite from going through the applied ones in order.
 */
export function pendingOf(read: Read, vault: VaultId): PendingPlainChange[] {
  return read
    .all(
      `SELECT * FROM plain_changes INDEXED BY plain_changes_pending_target
       WHERE vault = ? AND state = 'pending' ORDER BY seq, ordinal, file`,
      vault,
    )
    .map(toChange);
}

const PENDING_FROM = `SELECT * FROM plain_changes INDEXED BY plain_changes_pending_source
  WHERE vault = ? AND state = 'pending'`;
const PENDING_TO = `SELECT * FROM plain_changes INDEXED BY plain_changes_pending_target
  WHERE vault = ? AND state = 'pending'`;

/** The vault's pending changes with the path as their source or target, in apply order. */
export function pendingAt(read: Read, vault: VaultId, path: string): PendingPlainChange[] {
  const found = new Map<string, PendingPlainChange>();
  const rows = [
    ...read.all(`${PENDING_FROM} AND from_path = ?`, vault, path),
    ...read.all(`${PENDING_TO} AND to_path = ?`, vault, path),
  ];
  for (const change of rows.map(toChange)) found.set(changeKey(change), change);
  return [...found.values()].sort(byApplyOrder);
}

/** The vault's pending changes touching the path, a path above it or a path below it. */
export function pendingTouching(read: Read, vault: VaultId, path: string): PendingPlainChange[] {
  const at = [path, ...ancestorsOf(path)].flatMap((one) => pendingAt(read, vault, one));
  // Every path below starts with the path and "/", and "0" is the character after "/".
  const below = [
    ...read.all(
      `${PENDING_FROM} AND from_path > ? AND from_path < ?`,
      vault,
      `${path}/`,
      `${path}0`,
    ),
    ...read.all(`${PENDING_TO} AND to_path > ? AND to_path < ?`, vault, `${path}/`, `${path}0`),
  ];
  return [...at, ...below.map(toChange)];
}

/** The floor below which a revision loses the protection of history. */
export function retentionFloorOf(read: Read, vault: VaultId): Seq {
  const row = read.get("SELECT retention_floor FROM vaults WHERE vault = ?", vault);
  return toSeq((row?.retention_floor as bigint | undefined) ?? 0n);
}

/**
 * SQL for "revision `r` is the one its file had at the position": no revision of the file at or
 * below the position has a higher ordinal.
 */
export const LATEST_AT = `NOT EXISTS (
  SELECT 1 FROM revisions n
  WHERE n.vault = r.vault AND n.file = r.file AND n.ordinal > r.ordinal AND n.seq <= ?)`;
