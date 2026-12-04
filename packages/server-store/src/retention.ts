/**
 * What retention will need of the store: which content is protected, and the four changes it makes.
 * The jobs that decide when to make them belong to a later feature.
 */
import { type ContentHash, type Seq, toSafeCount, type VaultId } from "@obsidockd/protocol";
import type { BlobStore } from "./blobs.js";
import type { JournalDatabase, Read } from "./database.js";
import { liveAtUndoPoint } from "./reads.js";
import { retentionFloorOf } from "./tables.js";

/** What retention may never remove (rules 13 and 21, FR-069, FR-129). */
export function isProtected(read: Read, vault: VaultId, hash: ContentHash): boolean {
  const found = (sql: string, ...params: readonly (string | bigint)[]): boolean =>
    read.get(`SELECT 1 AS found FROM ${sql} LIMIT 1`, ...params) !== undefined;
  return (
    found("pins WHERE vault = ? AND hash = ?", vault, hash) ||
    found("findings WHERE vault = ? AND hash = ? AND state IN ('held', 'flagged')", vault, hash) ||
    found(
      `plain_changes INDEXED BY plain_changes_pending_target
       WHERE vault = ? AND state = 'pending' AND (hash = ?
         OR EXISTS (SELECT 1 FROM json_each(preserved) WHERE value = ?))`,
      vault,
      hash,
      hash,
    ) ||
    found(
      `revisions r WHERE r.vault = ? AND r.hash = ? AND (r.seq >= ? OR NOT EXISTS (
         SELECT 1 FROM revisions n
         WHERE n.vault = r.vault AND n.file = r.file AND n.ordinal > r.ordinal))`,
      vault,
      hash,
      retentionFloorOf(read, vault),
    ) ||
    liveAtUndoPoint(read, vault, "r.hash = ?", hash)
  );
}

export class RetentionSteps {
  readonly #database: JournalDatabase;
  readonly #blobs: BlobStore;
  #holds = 0;

  constructor(database: JournalDatabase, blobs: BlobStore) {
    this.#database = database;
    this.#blobs = blobs;
  }

  /** Revisions below this position lose the protection of history. It never goes back. */
  setFloor(vault: VaultId, floor: Seq): void {
    this.#raise("retention_floor", vault, floor);
  }

  /** Manifest snapshots below this position can no longer be served (FR-121). */
  expireSnapshotsBelow(vault: VaultId, seq: Seq): void {
    this.#raise("snapshot_floor", vault, seq);
  }

  #raise(column: "retention_floor" | "snapshot_floor", vault: VaultId, seq: Seq): void {
    this.#database.transaction((write) => {
      write.run(
        `UPDATE vaults SET ${column} = ? WHERE vault = ? AND ${column} < ?`,
        seq,
        vault,
        seq,
      );
    });
  }

  /**
   * Keeps every content where it is until the returned call. A backup and an export hold it while
   * they copy, so that no content the journal named when they began goes before they have read it.
   */
  holdContent(): () => void {
    this.#holds++;
    let held = true;
    return () => {
      if (held) this.#holds--;
      held = false;
    };
  }

  /** Whether a backup or an export holds the contents now. */
  get contentHeld(): boolean {
    return this.#holds > 0;
  }

  /**
   * Removes content that retention may remove. Returns false when a rule still protects it, and
   * while a backup or an export holds the contents.
   */
  releaseContent(vault: VaultId, hash: ContentHash): boolean {
    if (this.#holds > 0) return false;
    const released = this.#database.transaction((write) => {
      const held = write.get(
        "SELECT 1 AS found FROM blobs WHERE vault = ? AND hash = ?",
        vault,
        hash,
      );
      if (held === undefined || isProtected(write, vault, hash)) return false;
      write.run("DELETE FROM blobs WHERE vault = ? AND hash = ?", vault, hash);
      return true;
    });
    // The record goes first, so a crash leaves a file nothing names and never a record of none.
    if (released) this.#blobs.removeFile(vault, hash);
    return released;
  }

  /** Removes position records below the floor, except any an undo point names (rule 18). */
  prunePositionsBelow(vault: VaultId, floor: Seq): void {
    this.#database.transaction((write) => {
      write.run(
        `DELETE FROM positions WHERE vault = ? AND seq < ?
           AND seq NOT IN (SELECT position FROM undo_points WHERE vault = ?)`,
        vault,
        floor,
        vault,
      );
    });
  }

  /**
   * Removes every content-only edit superseded by a later entry for the same file (rule 9, FR-012).
   * The later entry may be of any kind, but it must carry a revision of the file, so the file's
   * latest entry always stays. Returns how many entries went.
   */
  compact(vault: VaultId): number {
    return this.#database.transaction((write) => {
      const removable = write.all(
        `SELECT e.seq FROM entries e
         JOIN entry_revisions x ON x.vault = e.vault AND x.seq = e.seq
         JOIN revisions r ON r.vault = x.vault AND r.revision = x.revision
         WHERE e.vault = ? AND e.kind = 'edit' AND e.revision_count = 1
           AND NOT EXISTS (SELECT 1 FROM json_each(r.changes) WHERE value <> 'content')
           AND EXISTS (
             SELECT 1 FROM revisions later
             JOIN entry_revisions named
               ON named.vault = later.vault AND named.revision = later.revision
             WHERE later.vault = r.vault AND later.file = r.file AND named.seq > e.seq)`,
        vault,
      );
      for (const { seq } of removable) {
        for (const table of ["entries", "entry_revisions", "entry_members"]) {
          write.run(`DELETE FROM ${table} WHERE vault = ? AND seq = ?`, vault, seq as bigint);
        }
      }
      write.run(
        "UPDATE vaults SET entry_count = max(0, entry_count - ?) WHERE vault = ?",
        removable.length,
        vault,
      );
      return toSafeCount(removable.length);
    });
  }
}
