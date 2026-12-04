/** The one transaction of a commit (data-model section 6, rules 1, 11, 13, 17, 20 and 23). */

import { createHash } from "node:crypto";
import {
  base64UrlEncode,
  type ContentHash,
  historyCheckFromBytes,
  toSafeCount,
  toSeq,
  utf8Encode,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import type {
  CommitReceipt,
  CommitTransaction,
  DiskFindingCategory,
  DiskFindingRecord,
  File,
  FindingId,
  JournalEntry,
  PendingPlainChange,
  Revision,
  Vault,
} from "@obsidockd/server-core";
import { decodeRecord, encodeRecord } from "./codec.js";
import type { Read, Write } from "./database.js";
import { fileOf, headOf, vaultOf } from "./tables.js";

export type CommitRefusal = "precondition-failed" | "content-gone";
export type CommitResult = CommitReceipt | CommitRefusal;

const NO_CHECK = historyCheckFromBytes(new Uint8Array(32));

const OPEN_FINDING_STATES: ReadonlySet<DiskFindingRecord["state"]> = new Set(["held", "flagged"]);
export const isOpenFinding = (finding: DiskFindingRecord): boolean =>
  OPEN_FINDING_STATES.has(finding.state);

/** The record ID of data-model 2.17: the SHA-256 of the vault, path, category, hash and occurrence. */
export function deriveFindingId(
  vault: VaultId,
  path: VaultPath,
  category: DiskFindingCategory,
  hash: ContentHash | null,
  occurrence: number,
): FindingId {
  const text = [vault, path, category, hash ?? "", occurrence].join("\u0000");
  const digest = createHash("sha256").update(utf8Encode(text)).digest();
  return base64UrlEncode(Uint8Array.from(digest)) as FindingId;
}

export function expectHolds(read: Read, transaction: CommitTransaction): boolean {
  const { vault, expect } = transaction;
  if (expect.head !== headOf(read, vault)) return false;
  return expect.files.every(
    (expected) =>
      (fileOf(read, vault, expected.file)?.latestRevision ?? "absent") === expected.latestRevision,
  );
}

/** Every content hash the transaction relies on (rule 13). */
export function referencedHashes(transaction: CommitTransaction): ReadonlySet<ContentHash> {
  const hashes = new Set<ContentHash>();
  for (const revision of transaction.revisions ?? []) hashes.add(revision.contentHash);
  for (const change of transaction.pendingPlain ?? []) {
    if (change.contentHash !== null) hashes.add(change.contentHash);
  }
  for (const pin of transaction.pins ?? []) hashes.add(pin);
  for (const preserved of transaction.preserveDisk ?? []) hashes.add(preserved.hash);
  // A record marked unavailable states that its content cannot be used, so it needs none (FR-139).
  for (const finding of transaction.findings ?? []) {
    const { contentHash } = finding;
    if (contentHash === null || !isOpenFinding(finding)) continue;
    if (finding.unavailableReason === null) hashes.add(contentHash);
  }
  return hashes;
}

/** Throws when the transaction would rewrite history, or make a revision with no entry (rule 23). */
export function assertValid(read: Read, transaction: CommitTransaction): void {
  const { vault, entry } = transaction;
  if (entry !== undefined) {
    const known = read.get(
      "SELECT 1 AS found FROM entries WHERE vault = ? AND seq = ?",
      vault,
      entry.seq,
    );
    if (known !== undefined) throw new RangeError("a committed journal entry cannot be rewritten");
    if (entry.seq <= headOf(read, vault)) {
      throw new RangeError("a new entry must follow the vault's head");
    }
  }
  const named = new Set(entry?.revisions ?? []);
  for (const { revisionId } of transaction.revisions ?? []) {
    const used = read.get(
      "SELECT 1 AS found FROM revisions WHERE vault = ? AND revision = ?",
      vault,
      revisionId,
    );
    if (used !== undefined) throw new RangeError("a revision identifier cannot be used twice");
    if (!named.has(revisionId)) {
      throw new RangeError("a revision must be named by the journal entry committed with it");
    }
  }
}

/** Writes every record of the transaction. */
export function applyCommit(
  write: Write,
  transaction: CommitTransaction,
  nowMs: number,
): CommitReceipt {
  const { vault } = transaction;
  const receipt = putVault(write, transaction);
  if (transaction.meta !== undefined) putMeta(write, transaction.meta);
  for (const epoch of transaction.epochs ?? []) {
    put(write, "epochs", { epoch: epoch.epoch }, {}, epoch);
  }
  if (transaction.entry !== undefined) addEntry(write, transaction.entry, nowMs);
  for (const revision of transaction.revisions ?? []) {
    addRevision(write, vault, revision);
    // The upload has served its purpose. A finished upload that is still recorded is abandoned.
    write.run(
      "DELETE FROM uploads WHERE vault = ? AND hash = ? AND complete = 1",
      vault,
      revision.contentHash,
    );
  }
  for (const file of transaction.files ?? []) putFile(write, vault, file);
  if (transaction.position !== undefined) {
    write.run(
      `INSERT INTO positions (vault, seq, check_value) VALUES (?, ?, ?)
       ON CONFLICT (vault, seq) DO UPDATE SET check_value = excluded.check_value`,
      vault,
      transaction.position.seq,
      transaction.position.check,
    );
  }
  if (transaction.operation !== undefined) {
    const { operation } = transaction;
    put(write, "operations", { vault, operation: operation.operationId }, {}, operation);
  }
  for (const change of transaction.pendingPlain ?? []) putChange(write, change);
  for (const { path, hash } of transaction.preserveDisk ?? []) preserve(write, vault, path, hash);
  for (const pin of transaction.pins ?? []) {
    write.run("INSERT OR IGNORE INTO pins (vault, hash) VALUES (?, ?)", vault, pin);
  }
  if (transaction.device !== undefined) {
    const { device } = transaction;
    put(write, "devices", { vault: device.vaultId, device: device.deviceId }, {}, device);
  }
  for (const lineage of transaction.lineages ?? []) {
    put(write, "lineages", { lineage: lineage.lineage }, {}, lineage);
  }
  if (transaction.coldStart !== undefined) {
    const { coldStart } = transaction;
    const key = { device: coldStart.deviceId, cold_start: coldStart.coldStartId };
    put(write, "cold_starts", key, {}, coldStart);
  }
  for (const hold of transaction.holds ?? []) {
    const { holdId, vaultId, operationId, fileId } = hold;
    const columns = { vault: vaultId, operation: operationId, file: fileId };
    put(write, "holds", { hold: holdId }, columns, hold);
  }
  for (const finding of transaction.findings ?? []) putFinding(write, finding);
  for (const point of transaction.undoPoints ?? []) {
    const columns = { vault: point.vaultId, position: point.position.seq };
    put(write, "undo_points", { undo_point: point.undoPointId }, columns, point);
  }
  for (const id of transaction.removeUndoPoints ?? []) {
    write.run("DELETE FROM undo_points WHERE undo_point = ?", id);
  }
  for (const job of transaction.jobs ?? []) {
    put(write, "jobs", { job: job.jobId }, { vault: job.vaultId, state: job.state }, job);
  }
  return receipt;
}

type Columns = Readonly<Record<string, string | number | bigint | null>>;

/** Adds a record, or replaces the one under the same key in its place. */
function put(write: Write, table: string, key: Columns, columns: Columns, record: unknown): void {
  const values = { ...key, ...columns, record: encodeRecord(record) };
  const names = Object.keys(values);
  const updates = [...Object.keys(columns), "record"].map((name) => `${name} = excluded.${name}`);
  write.run(
    `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})
     ON CONFLICT (${Object.keys(key).join(", ")}) DO UPDATE SET ${updates.join(", ")}`,
    ...Object.values(values),
  );
}

export function putMeta(write: Write, meta: CommitTransaction["meta"]): void {
  put(write, "server_meta", { id: 1 }, {}, meta);
}

export function putEpoch(write: Write, epoch: NonNullable<CommitTransaction["epochs"]>[0]): void {
  put(write, "epochs", { epoch: epoch.epoch }, {}, epoch);
}

function putVault(write: Write, transaction: CommitTransaction): CommitReceipt {
  const vault: Vault = {
    ...(vaultOf(write, transaction.vault) ?? {
      vaultId: transaction.vault,
      nextSeq: toSeq(1n),
      head: toSeq(0n),
      headCheck: NO_CHECK,
      entryCount: toSafeCount(0),
    }),
    ...(transaction.vaultUpdate ?? {}),
  };
  write.run(
    `INSERT INTO vaults (vault, next_seq, head, head_check, entry_count) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (vault) DO UPDATE SET next_seq = excluded.next_seq, head = excluded.head,
       head_check = excluded.head_check, entry_count = excluded.entry_count`,
    vault.vaultId,
    vault.nextSeq,
    vault.head,
    vault.headCheck,
    vault.entryCount,
  );
  return { head: vault.head, headCheck: vault.headCheck };
}

function addEntry(write: Write, entry: JournalEntry, nowMs: number): void {
  const { vaultId, seq, revisions, members, ...rest } = entry;
  write.run(
    `INSERT INTO entries (vault, seq, kind, record, member_count, revision_count, committed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    vaultId,
    seq,
    entry.kind,
    encodeRecord(rest),
    members.length,
    revisions.length,
    nowMs,
  );
  for (const [position, revision] of revisions.entries()) {
    write.run(
      "INSERT INTO entry_revisions (vault, seq, position, revision) VALUES (?, ?, ?, ?)",
      vaultId,
      seq,
      position,
      revision,
    );
  }
  for (const [position, member] of members.entries()) {
    write.run(
      `INSERT INTO entry_members (vault, seq, position, file, revision, from_path, to_path)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      vaultId,
      seq,
      position,
      member.fileId,
      member.revisionId,
      member.fromPath,
      member.toPath,
    );
  }
}

function addRevision(write: Write, vault: VaultId, revision: Revision): void {
  write.run(
    `INSERT INTO revisions (vault, revision, file, ordinal, seq, hash, size, path, canonical_key,
       state, operation, parents, changes, origin, role)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    vault,
    revision.revisionId,
    revision.fileId,
    revision.fileOrdinal,
    revision.seq,
    revision.contentHash,
    revision.size,
    revision.path,
    revision.canonicalKey,
    revision.state,
    revision.operationId,
    JSON.stringify(revision.parents),
    JSON.stringify(revision.changes),
    revision.origin,
    revision.role,
  );
}

/** Only `applyPlainFile` moves `lastAppliedRevision`, so a stale value cannot rewind it. */
function putFile(write: Write, vault: VaultId, file: File): void {
  write.run(
    `INSERT INTO files (vault, file, path, canonical_key, state, latest, latest_content,
       latest_path, copy_of_file, copy_of_key, last_applied)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (vault, file) DO UPDATE SET path = excluded.path,
       canonical_key = excluded.canonical_key, state = excluded.state, latest = excluded.latest,
       latest_content = excluded.latest_content, latest_path = excluded.latest_path,
       copy_of_file = excluded.copy_of_file, copy_of_key = excluded.copy_of_key`,
    vault,
    file.fileId,
    file.path,
    file.canonicalKey,
    file.state,
    file.latestRevision,
    file.latestContentRevision,
    file.latestPathRevision,
    file.conflictCopyOf?.fileId ?? null,
    file.conflictCopyOf?.canonicalKey ?? null,
    file.lastAppliedRevision,
  );
}

function putChange(write: Write, change: PendingPlainChange): void {
  write.run(
    `INSERT INTO plain_changes (vault, seq, ordinal, file, action, from_path, to_path, hash, state,
       preserved)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (vault, seq, ordinal, file) DO UPDATE SET action = excluded.action,
       from_path = excluded.from_path, to_path = excluded.to_path, hash = excluded.hash,
       state = excluded.state, preserved = excluded.preserved`,
    change.vaultId,
    change.seq,
    change.ordinal,
    change.fileId,
    change.action,
    change.fromPath,
    change.toPath,
    change.contentHash,
    change.state,
    JSON.stringify(change.preservedDiskHashes),
  );
}

/** Adds the hash to every unapplied change for the path (FR-137). */
function preserve(write: Write, vault: VaultId, path: VaultPath, hash: ContentHash): void {
  write.run(
    `UPDATE plain_changes INDEXED BY plain_changes_pending_target SET preserved = json_insert(preserved, '$[#]', ?)
     WHERE vault = ? AND state = 'pending' AND (from_path = ? OR to_path = ?)
       AND NOT EXISTS (SELECT 1 FROM json_each(preserved) WHERE value = ?)`,
    hash,
    vault,
    path,
    path,
    hash,
  );
}

/** Writes a finding unless an open record already holds the same difference (rule 20). */
export function putFinding(write: Write, record: DiskFindingRecord): void {
  const known = write.get("SELECT record FROM findings WHERE finding = ?", record.findingId);
  if (known !== undefined) {
    const { occurrence } = decodeRecord<DiskFindingRecord>(known.record);
    storeFinding(write, { ...record, occurrence });
    return;
  }
  const same = write
    .all(
      `SELECT record FROM findings WHERE vault = ? AND path = ? AND category = ? AND hash IS ?`,
      record.vaultId,
      record.path,
      record.category,
      record.contentHash,
    )
    .map((row) => decodeRecord<DiskFindingRecord>(row.record));
  if (same.some(isOpenFinding)) return;
  const last = Math.max(0, ...same.map((other) => other.occurrence));
  const occurrence = toSafeCount(Math.max(record.occurrence, last + 1));
  if (occurrence === record.occurrence) {
    storeFinding(write, record);
    return;
  }
  const { vaultId, path, category, contentHash } = record;
  const findingId = deriveFindingId(vaultId, path, category, contentHash, occurrence);
  storeFinding(write, { ...record, findingId, occurrence });
}

export function storeFinding(write: Write, finding: DiskFindingRecord): void {
  const { findingId, vaultId, path, category, contentHash, state, occurrence } = finding;
  const columns = { vault: vaultId, path, category, hash: contentHash, state, occurrence };
  put(write, "findings", { finding: findingId }, columns, finding);
}
