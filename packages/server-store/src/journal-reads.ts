/**
 * What the owner's page shows of the journal. Every list has a limit and begins after a place the
 * caller names, and every read is of the read-only connection, so no list waits in the write lane.
 */
import type {
  ContentHash,
  DeviceId,
  FileId,
  JournalEntryKind,
  RevisionId,
  RevisionOrigin,
  VaultId,
  VaultPath,
} from "@obsidockd/protocol";
import type {
  DeleteHold,
  DiskFindingRecord,
  JournalEntry,
  UndoPoint,
  VaultRestoreJob,
} from "@obsidockd/server-core";
import { decodeRecord } from "./codec.js";
import type { Read, Row } from "./database.js";

export interface ActivityRow {
  readonly seq: bigint;
  readonly kind: JournalEntryKind;
  readonly origin: RevisionOrigin | null;
  /** The device that made it. Null for a change of none, and for an entry of an earlier version. */
  readonly device: DeviceId | null;
  readonly path: string | null;
  /** More than one for a folder that moved. */
  readonly files: number;
  readonly atMs: number;
}

export interface FileRow {
  readonly file: FileId;
  readonly path: string;
  readonly deleted: boolean;
  readonly changedAtMs: number | null;
}

export interface FileFacts {
  readonly file: FileId;
  readonly vault: VaultId;
  readonly path: string;
  readonly deleted: boolean;
  readonly latest: RevisionId;
}

export interface VersionFacts {
  readonly vault: VaultId;
  readonly revision: RevisionId;
  readonly file: FileId;
  readonly path: VaultPath;
  readonly hash: ContentHash;
  readonly size: number;
  readonly deleted: boolean;
}

/** One live file as a device's first look at the vault needs it. */
export interface LiveFileRow {
  readonly path: string;
  readonly hash: ContentHash | null;
  readonly size: number;
}

export interface VersionRow {
  readonly revision: RevisionId;
  readonly ordinal: number;
  readonly kind: JournalEntryKind | null;
  readonly origin: RevisionOrigin;
  readonly atMs: number | null;
  readonly size: number;
  readonly path: string;
  /** The path before, when this version changed it. */
  readonly fromPath: string | null;
  readonly deleted: boolean;
  readonly contentKept: boolean;
  /** The device whose change made it, or null for one the server made. */
  readonly device: string | null;
}

export interface ConflictRow {
  readonly file: FileId;
  readonly copyPath: string;
  /** The file the copy was made beside, or null when it is gone. */
  readonly path: string | null;
  readonly madeAtMs: number | null;
}

export interface UndoPointRow {
  readonly point: UndoPoint;
  readonly restoredToMs: number | null;
  readonly running: boolean;
  readonly left: readonly { readonly path: string | null; readonly reason: string }[];
}

export interface Counted<T> {
  /** The place in the list, for the next page. */
  readonly row: bigint;
  readonly value: T;
}

/** With the newest version of its file, which a change made of it must name. */
export type FindingRow = DiskFindingRecord & { readonly latest: RevisionId | null };

export type HoldRow = DeleteHold & { readonly path: string | null };

/** At most this many files a job left are told. */
const LEFT_TOLD = 200;

const numberOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

export class JournalReads {
  readonly #read: Read;

  constructor(read: Read) {
    this.#read = read;
  }

  #timeOf(vault: VaultId, seq: bigint): number | null {
    const row = this.#read.get(
      "SELECT committed_at AS at FROM entries WHERE vault = ? AND seq = ?",
      vault,
      seq,
    );
    return numberOrNull(row?.at);
  }

  /** The newest change of the vault. */
  lastChangeAtMs(vault: VaultId): number | null {
    const row = this.#read.get(
      "SELECT committed_at AS at FROM entries WHERE vault = ? ORDER BY seq DESC LIMIT 1",
      vault,
    );
    return numberOrNull(row?.at);
  }

  /** The newest entry that was committed at a time or before it. */
  seqAt(vault: VaultId, atMs: number): bigint | null {
    const row = this.#read.get(
      "SELECT max(seq) AS seq FROM entries WHERE vault = ? AND committed_at <= ?",
      vault,
      atMs,
    );
    return (row?.seq ?? null) as bigint | null;
  }

  /** Newest first, those before a sequence. */
  activity(vault: VaultId, before: bigint | null, limit: number): readonly ActivityRow[] {
    const columns = "SELECT seq, kind, record, member_count, committed_at FROM entries";
    const rows =
      before === null
        ? this.#read.all(`${columns} WHERE vault = ? ORDER BY seq DESC LIMIT ?`, vault, limit)
        : this.#read.all(
            `${columns} WHERE vault = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
            vault,
            before,
            limit,
          );
    return rows.map((row) => {
      const seq = row.seq as bigint;
      const first = this.#read.get(
        `SELECT r.path, r.origin FROM entry_revisions e
         JOIN revisions r ON r.vault = e.vault AND r.revision = e.revision
         WHERE e.vault = ? AND e.seq = ? ORDER BY e.position LIMIT 1`,
        vault,
        seq,
      );
      return {
        seq,
        kind: row.kind as JournalEntryKind,
        origin: (first?.origin ?? null) as RevisionOrigin | null,
        device: decodeRecord<Partial<Pick<JournalEntry, "device">>>(row.record).device ?? null,
        path: (first?.path as string | undefined) ?? this.#namedPath(vault, row),
        files: Math.max(1, Number(row.member_count)),
        atMs: Number(row.committed_at),
      };
    });
  }

  /** An entry that made no revision names its file. */
  #namedPath(vault: VaultId, row: Row): string | null {
    const { fileId } = decodeRecord<Pick<JournalEntry, "fileId">>(row.record);
    return fileId === null ? null : this.#pathOf(vault, fileId);
  }

  #pathOf(vault: VaultId, file: string): string | null {
    const row = this.#read.get("SELECT path FROM files WHERE vault = ? AND file = ?", vault, file);
    return (row?.path ?? null) as string | null;
  }

  /** What is known of these files, in the same order. */
  filesOf(vault: VaultId, files: readonly string[]): readonly FileRow[] {
    return files.flatMap((file) => {
      const row = this.#read.get(
        `SELECT f.path, f.state, e.committed_at AS at FROM files f
         LEFT JOIN revisions r ON r.vault = f.vault AND r.revision = f.latest
         LEFT JOIN entries e ON e.vault = r.vault AND e.seq = r.seq
         WHERE f.vault = ? AND f.file = ?`,
        vault,
        file,
      );
      if (row === undefined) return [];
      return [
        {
          file: file as FileId,
          path: row.path as string,
          deleted: row.state === "deleted",
          changedAtMs: numberOrNull(row.at),
        },
      ];
    });
  }

  /** A version and where its content is, or null for no such version. */
  version(vault: VaultId, revision: string): VersionFacts | null {
    const row = this.#read.get(
      "SELECT file, path, hash, size, state FROM revisions WHERE vault = ? AND revision = ?",
      vault,
      revision,
    );
    if (row === undefined) return null;
    return {
      vault,
      revision: revision as RevisionId,
      file: row.file as FileId,
      path: row.path as VaultPath,
      hash: row.hash as ContentHash,
      size: Number(row.size),
      deleted: row.state === "deleted",
    };
  }

  /** A live second copy and the live file beside it, or null when one of them is gone. */
  conflict(
    vault: VaultId,
    copy: string,
  ): { readonly copy: FileFacts; readonly of: FileFacts } | null {
    const row = this.#read.get(
      "SELECT copy_of_file FROM files WHERE vault = ? AND file = ? AND state = 'live'",
      vault,
      copy,
    );
    if (row === undefined || row.copy_of_file === null) return null;
    const mine = this.file(vault, copy);
    const other = this.file(vault, row.copy_of_file as string);
    if (mine === null || other === null || other.deleted) return null;
    return { copy: mine, of: other };
  }

  /**
   * The live files of the vault by their path, those after a path: each with the hash and the size
   * of its newest version. One page reads its own rows alone, by the index of live paths, so a vault
   * of any size costs a page what the page holds.
   */
  liveFiles(vault: VaultId, after: string | null, limit: number): readonly LiveFileRow[] {
    const rows = this.#read.all(
      `SELECT f.path, r.hash, r.size FROM files f INDEXED BY files_by_path
       LEFT JOIN revisions r ON r.vault = f.vault AND r.revision = f.latest
       WHERE f.vault = ? AND f.state = 'live' AND f.path > ?
       ORDER BY f.path LIMIT ?`,
      vault,
      after ?? "",
      limit,
    );
    return rows.map((row) => ({
      path: row.path as string,
      hash: (row.hash ?? null) as ContentHash | null,
      size: Number(row.size ?? 0),
    }));
  }

  file(vault: VaultId, file: string): FileFacts | null {
    const row = this.#read.get(
      "SELECT path, state, latest FROM files WHERE vault = ? AND file = ?",
      vault,
      file,
    );
    if (row === undefined) return null;
    return {
      file: file as FileId,
      vault,
      path: row.path as string,
      deleted: row.state === "deleted",
      latest: row.latest as RevisionId,
    };
  }

  /** The versions of one file, newest first, those below an ordinal. */
  versions(
    vault: VaultId,
    file: string,
    before: number | null,
    limit: number,
  ): readonly VersionRow[] {
    const rows = this.#read.all(
      `SELECT r.revision, r.ordinal, r.origin, r.size, r.path, r.state,
         e.kind AS kind, e.committed_at AS at, e.record AS entry, b.state AS blob,
         (SELECT p.path FROM revisions p
          WHERE p.vault = r.vault AND p.file = r.file AND p.ordinal = r.ordinal - 1) AS before_path
       FROM revisions r
       LEFT JOIN entries e ON e.vault = r.vault AND e.seq = r.seq
       LEFT JOIN blobs b ON b.vault = r.vault AND b.hash = r.hash
       WHERE r.vault = ? AND r.file = ? AND r.ordinal < ?
       ORDER BY r.ordinal DESC LIMIT ?`,
      vault,
      file,
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    );
    return rows.map((row) => ({
      revision: row.revision as RevisionId,
      ordinal: Number(row.ordinal),
      kind: row.kind as JournalEntryKind | null,
      origin: row.origin as RevisionOrigin,
      atMs: numberOrNull(row.at),
      size: Number(row.size),
      path: row.path as string,
      fromPath:
        row.before_path === null || row.before_path === row.path
          ? null
          : (row.before_path as string),
      deleted: row.state === "deleted",
      contentKept: row.blob === "held",
      device:
        row.entry === null
          ? null
          : (decodeRecord<Partial<Pick<JournalEntry, "device">>>(row.entry).device ?? null),
    }));
  }

  /** The live second copies, those after a file. */
  conflicts(vault: VaultId, after: string | null, limit: number): readonly ConflictRow[] {
    const rows = this.#read.all(
      `SELECT c.file, c.path, o.path AS original,
         (SELECT e.committed_at FROM revisions r
          JOIN entries e ON e.vault = r.vault AND e.seq = r.seq
          WHERE r.vault = c.vault AND r.file = c.file ORDER BY r.ordinal LIMIT 1) AS at
       FROM files c INDEXED BY files_by_copied_file
       LEFT JOIN files o ON o.vault = c.vault AND o.file = c.copy_of_file AND o.state = 'live'
       WHERE c.vault = ? AND c.copy_of_file IS NOT NULL AND c.state = 'live' AND c.file > ?
       ORDER BY c.file LIMIT ?`,
      vault,
      after ?? "",
      limit,
    );
    return rows.map((row) => ({
      file: row.file as FileId,
      copyPath: row.path as string,
      path: row.original as string | null,
      madeAtMs: numberOrNull(row.at),
    }));
  }

  /** The newest undo points, oldest first, with what their newest job left. */
  undoPoints(vault: VaultId, limit: number): readonly UndoPointRow[] {
    const points = this.#read
      .all(
        "SELECT record FROM undo_points WHERE vault = ? ORDER BY rowid DESC LIMIT ?",
        vault,
        limit,
      )
      .map((row) => decodeRecord<UndoPoint>(row.record))
      .reverse();
    if (points.length === 0) return [];
    const jobs = this.#read
      .all("SELECT record FROM jobs WHERE vault = ? ORDER BY rowid DESC LIMIT ?", vault, 2 * limit)
      .map((row) => decodeRecord<VaultRestoreJob>(row.record));
    return points.map((point) => {
      const job = jobs.find((one) => one.undoPointId === point.undoPointId);
      return {
        point,
        restoredToMs: this.#timeOf(vault, point.restorePosition.seq),
        running: job?.state === "running",
        left: (job?.listed ?? []).slice(0, LEFT_TOLD).map(({ fileId, reason }) => ({
          path: this.#pathOf(vault, fileId),
          reason,
        })),
      };
    });
  }

  /** The deletes that wait for the owner, oldest first, those after a place in the list. */
  holds(vault: VaultId, after: bigint, limit: number): readonly Counted<HoldRow>[] {
    return this.#read
      .all(
        `SELECT h.rowid AS row, h.record, f.path FROM holds h
         LEFT JOIN files f ON f.vault = h.vault AND f.file = h.file
         WHERE h.vault = ? AND h.rowid > ? AND json_extract(h.record, '$.state') = 'pending'
         ORDER BY h.rowid LIMIT ?`,
        vault,
        after,
        limit,
      )
      .map((row) => ({
        row: row.row as bigint,
        value: {
          ...decodeRecord<DeleteHold>(row.record),
          path: (row.path ?? null) as string | null,
        },
      }));
  }

  /** The findings that wait for the owner, oldest first, those after a place in the list. */
  findings(vault: VaultId, after: bigint, limit: number): readonly Counted<FindingRow>[] {
    return this.#read
      .all(
        `SELECT d.rowid AS row, d.record, f.latest FROM findings d
         LEFT JOIN files f ON f.vault = d.vault AND f.state = 'live'
           AND f.file = json_extract(d.record, '$.fileId')
         WHERE d.vault = ? AND d.rowid > ? AND d.state IN ('held', 'flagged')
         ORDER BY d.rowid LIMIT ?`,
        vault,
        after,
        limit,
      )
      .map((row) => ({
        row: row.row as bigint,
        value: {
          ...decodeRecord<DiskFindingRecord>(row.record),
          latest: (row.latest ?? null) as RevisionId | null,
        },
      }));
  }

  /** A finding by its name, open or not, or null for no such finding of the vault. */
  finding(vault: VaultId, id: string): FindingRow | null {
    const row = this.#read.get(
      `SELECT d.record, f.latest FROM findings d
       LEFT JOIN files f ON f.vault = d.vault AND f.state = 'live'
         AND f.file = json_extract(d.record, '$.fileId')
       WHERE d.vault = ? AND d.finding = ?`,
      vault,
      id,
    );
    if (row === undefined) return null;
    return {
      ...decodeRecord<DiskFindingRecord>(row.record),
      latest: (row.latest ?? null) as RevisionId | null,
    };
  }

  /** The vault a hold, a finding or an undo point belongs to. */
  vaultOfTarget(kind: "hold" | "finding" | "undo-point", id: string): VaultId | null {
    const sql = {
      hold: "SELECT vault FROM holds WHERE hold = ?",
      finding: "SELECT vault FROM findings WHERE finding = ?",
      "undo-point": "SELECT vault FROM undo_points WHERE undo_point = ?",
    }[kind];
    return (this.#read.get(sql, id)?.vault ?? null) as VaultId | null;
  }

  // Deleted files and the space a vault takes, for the owner's page (spec 007).

  /**
   * The deleted files whose path holds the text, in the order asked for. Capital and small letters
   * count as one for A to Z. `content` is the last version that had content: a restore names it.
   */
  deletedFiles(
    vault: VaultId,
    find: string,
    sort: DeletedSort,
    offset: number,
    limit: number,
  ): readonly DeletedRow[] {
    const rows = this.#read.all(
      `SELECT f.file, f.path, f.latest, d.origin AS origin, e.committed_at AS at, e.record AS entry,
         c.revision AS content, c.size AS size, b.state AS blob
       FROM files f
       LEFT JOIN revisions d ON d.vault = f.vault AND d.revision = f.latest
       LEFT JOIN entries e ON e.vault = d.vault AND e.seq = d.seq
       LEFT JOIN revisions c ON c.vault = f.vault AND c.file = f.file AND c.ordinal = (
         SELECT max(l.ordinal) FROM revisions l
         WHERE l.vault = f.vault AND l.file = f.file AND l.state = 'live')
       LEFT JOIN blobs b ON b.vault = c.vault AND b.hash = c.hash
       WHERE ${DELETED_WHERE}
       ORDER BY ${DELETED_ORDER[sort]} LIMIT ? OFFSET ?`,
      vault,
      find,
      find,
      limit,
      offset,
    );
    return rows.map((row) => ({
      file: row.file as FileId,
      path: row.path as string,
      latest: row.latest as RevisionId,
      deletedAtMs: numberOrNull(row.at),
      origin: (row.origin ?? null) as RevisionOrigin | null,
      device:
        row.entry === null
          ? null
          : (decodeRecord<Partial<Pick<JournalEntry, "device">>>(row.entry).device ?? null),
      content: (row.content ?? null) as RevisionId | null,
      size: numberOrNull(row.size),
      contentKept: row.blob === "held",
    }));
  }

  /** How many deleted files have the text in their path. */
  deletedCount(vault: VaultId, find: string): number {
    const row = this.#read.get(
      `SELECT count(*) AS n FROM files f WHERE ${DELETED_WHERE}`,
      vault,
      find,
      find,
    );
    return Number(row?.n ?? 0n);
  }

  /** The device whose change made a file, or null for one the server made. */
  madeBy(vault: VaultId, file: string): DeviceId | null {
    const row = this.#read.get(
      `SELECT e.record AS entry FROM revisions r
       JOIN entries e ON e.vault = r.vault AND e.seq = r.seq
       WHERE r.vault = ? AND r.file = ? ORDER BY r.ordinal LIMIT 1`,
      vault,
      file,
    );
    if (row === undefined) return null;
    return decodeRecord<Partial<Pick<JournalEntry, "device">>>(row.entry).device ?? null;
  }

  /**
   * What a vault keeps, in three groups that add up to all of it. A content that several versions
   * share is counted once: with the files of now if one of them has it, else with the deleted files
   * if a restore of one would bring it back, else with the history.
   */
  storage(vault: VaultId): VaultStorage {
    const one = (sql: string): Row | undefined => this.#read.get(sql, vault);
    const live = one(
      `SELECT count(*) AS files, coalesce(sum(r.size), 0) AS bytes FROM files f
       JOIN revisions r ON r.vault = f.vault AND r.revision = f.latest
       WHERE f.vault = ? AND f.state = 'live'`,
    );
    const deleted = one(
      "SELECT count(*) AS files FROM files f WHERE f.vault = ? AND f.state = 'deleted'",
    );
    const kept = one(
      "SELECT coalesce(sum(size), 0) AS bytes FROM blobs WHERE vault = ? AND state = 'held'",
    );
    const ofNow = one(
      `SELECT coalesce(sum(b.size), 0) AS bytes FROM blobs b
       WHERE b.vault = ? AND b.state = 'held' AND ${USED_NOW}`,
    );
    const ofDeleted = one(
      `SELECT coalesce(sum(b.size), 0) AS bytes FROM blobs b
       WHERE b.vault = ? AND b.state = 'held' AND NOT ${USED_NOW} AND EXISTS (
         SELECT 1 FROM revisions r
         JOIN files f ON f.vault = r.vault AND f.file = r.file
         WHERE r.vault = b.vault AND r.hash = b.hash AND r.state = 'live' AND f.state = 'deleted'
           AND r.ordinal = (SELECT max(l.ordinal) FROM revisions l
             WHERE l.vault = r.vault AND l.file = r.file AND l.state = 'live'))`,
    );
    const total = Number(kept?.bytes ?? 0n);
    const nowBytes = Number(ofNow?.bytes ?? 0n);
    const deletedBytes = Number(ofDeleted?.bytes ?? 0n);
    return {
      vault,
      files: Number(live?.files ?? 0n),
      fileBytes: Number(live?.bytes ?? 0n),
      deletedFiles: Number(deleted?.files ?? 0n),
      keptBytes: total,
      keptForFiles: nowBytes,
      keptForDeleted: deletedBytes,
      keptForHistory: Math.max(0, total - nowBytes - deletedBytes),
    };
  }
}

export const DELETED_SORTS = ["newest", "oldest", "name", "largest"] as const;
export type DeletedSort = (typeof DELETED_SORTS)[number];

export interface DeletedRow {
  readonly file: FileId;
  readonly path: string;
  /** The delete: what a restore names as the version the owner saw. */
  readonly latest: RevisionId;
  readonly deletedAtMs: number | null;
  /** Where the delete came from: a device, the admin page, the server folder. */
  readonly origin: RevisionOrigin | null;
  /** The device that deleted it, or null for a delete that no device made. */
  readonly device: DeviceId | null;
  /** The last version that had content, or null when there is none. */
  readonly content: RevisionId | null;
  readonly size: number | null;
  /** False: the content is no longer there, so nothing can be restored. */
  readonly contentKept: boolean;
}

export interface VaultStorage {
  readonly vault: VaultId;
  /** The files there are now, and their size as plain files. */
  readonly files: number;
  readonly fileBytes: number;
  readonly deletedFiles: number;
  /** All content the vault keeps, each counted once. The next three add up to it. */
  readonly keptBytes: number;
  readonly keptForFiles: number;
  readonly keptForDeleted: number;
  readonly keptForHistory: number;
}

const DELETED_WHERE = `f.vault = ? AND f.state = 'deleted'
  AND (? = '' OR instr(lower(f.path), lower(?)) > 0)`;

const DELETED_ORDER: Readonly<Record<DeletedSort, string>> = {
  newest: "e.committed_at DESC, f.file DESC",
  oldest: "e.committed_at ASC, f.file ASC",
  name: "lower(f.path) ASC, f.file ASC",
  largest: "c.size DESC, f.file ASC",
};

/** The content is that of a file there is now. */
const USED_NOW = `EXISTS (
  SELECT 1 FROM revisions r
  JOIN files f ON f.vault = r.vault AND f.file = r.file
  WHERE r.vault = b.vault AND r.hash = b.hash AND f.state = 'live' AND f.latest = r.revision)`;
