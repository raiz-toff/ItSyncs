/**
 * An index of the paths, for finding a file by a part of its name in any case and any script. It is in
 * a database of its own and made from the journal alone, so nothing of it is in a commit, it can be
 * made again at any time, and the journal's schema is untouched.
 *
 * It follows the journal: before each search it reads what was committed since. The check value of the
 * position it stands at says whether it follows the same history. After a restore it does not, and it
 * is made anew, a few thousand files at a time.
 */
import { rmSync } from "node:fs";
import path from "node:path";
import type { VaultId } from "@obsidockd/protocol";
import { JournalDatabase, type Param, type Read, type Write } from "./database.js";
import { JournalUnusableError } from "./errors.js";
import { JOURNAL_AREA } from "./names.js";

const INDEX_FILE = "paths.sqlite";
const INDEX_VERSION = 1;
/** Files, or journal entries, taken in at once. */
const STEP = 500;
/** A part of a name shorter than this has no place in the index, so the paths are gone through. */
const TRIGRAM = 3;
/** How many paths are gone through in order before the index is asked. */
const IN_ORDER = 4_000;

const TABLES = [
  "CREATE TABLE follows (vault TEXT PRIMARY KEY NOT NULL, seq INTEGER NOT NULL, check_value TEXT NOT NULL)",
  `CREATE TABLE paths (
     id INTEGER PRIMARY KEY,
     vault TEXT NOT NULL,
     file TEXT NOT NULL,
     path TEXT NOT NULL,
     folded TEXT NOT NULL,
     UNIQUE (vault, file)
   )`,
  "CREATE INDEX paths_in_order ON paths (vault, path, file, folded)",
  `CREATE VIRTUAL TABLE parts USING fts5(
     folded, content = 'paths', content_rowid = 'id', tokenize = 'trigram case_sensitive 1', detail = 'none')`,
  `CREATE TRIGGER paths_added AFTER INSERT ON paths BEGIN
     INSERT INTO parts (rowid, folded) VALUES (new.id, new.folded);
   END`,
  `CREATE TRIGGER paths_removed AFTER DELETE ON paths BEGIN
     INSERT INTO parts (parts, rowid, folded) VALUES ('delete', old.id, old.folded);
   END`,
  `CREATE TRIGGER paths_changed AFTER UPDATE ON paths BEGIN
     INSERT INTO parts (parts, rowid, folded) VALUES ('delete', old.id, old.folded);
     INSERT INTO parts (rowid, folded) VALUES (new.id, new.folded);
   END`,
];

function prepare(write: Write): void {
  const version = Number(write.get("PRAGMA user_version")?.user_version ?? 0n);
  if (version === INDEX_VERSION) return;
  if (version !== 0) throw new JournalUnusableError("the index is of another version");
  for (const statement of TABLES) write.run(statement);
  write.run(`PRAGMA user_version = ${INDEX_VERSION}`);
}

/** One form for names that differ only in case or in how their letters are written. */
export function foldPath(text: string): string {
  return text.normalize("NFKC").toUpperCase().toLowerCase().normalize("NFKC");
}

export interface FoundPath {
  readonly file: string;
  readonly path: string;
}

export class PathIndex {
  readonly #database: JournalDatabase;
  readonly #journal: Read;

  private constructor(database: JournalDatabase, journal: Read) {
    this.#database = database;
    this.#journal = journal;
  }

  /** Opened after the store, whose lock covers the whole data directory. One that fails is made anew. */
  static open(directory: string, journal: Read): PathIndex {
    const file = path.join(directory, JOURNAL_AREA, INDEX_FILE);
    try {
      return new PathIndex(JournalDatabase.open(file, prepare), journal);
    } catch (error) {
      if (!(error instanceof JournalUnusableError)) throw error;
      for (const end of ["", "-wal", "-shm"]) rmSync(`${file}${end}`, { force: true });
      return new PathIndex(JournalDatabase.open(file, prepare), journal);
    }
  }

  close(): void {
    this.#database.close();
  }

  /** Takes in a little of what was committed since. True once it stands at the head. */
  followSome(vault: VaultId): boolean {
    const head = this.#journal.get("SELECT head, head_check FROM vaults WHERE vault = ?", vault);
    if (head === undefined) return true;
    const known = this.#database.read.get("SELECT * FROM follows WHERE vault = ?", vault);
    if (known === undefined || !this.#goesOn(vault, known.seq as bigint, known.check_value)) {
      return this.#beginAnew(vault, head.head as bigint, head.head_check as string);
    }
    const at = known.seq as bigint;
    if (this.#collecting.has(vault)) return this.#collect(vault, this.#collecting.get(vault) ?? "");
    if (at === head.head) return true;
    return this.#takeEntries(vault, at);
  }

  /** The files still to be read of a vault that is begun anew: those after this one. */
  readonly #collecting = new Map<VaultId, string>();

  /** Whether the index can go on from where it stands. Retention may have removed what came after. */
  #goesOn(vault: VaultId, seq: bigint, check: unknown): boolean {
    if (this.#collecting.has(vault)) return true;
    const row = this.#journal.get(
      `SELECT v.head, v.retention_floor AS floor, p.check_value AS kept FROM vaults v
       LEFT JOIN positions p ON p.vault = v.vault AND p.seq = ?
       WHERE v.vault = ?`,
      seq,
      vault,
    );
    if (row === undefined || seq === 0n) return row?.head === 0n;
    return row.kept === check && seq >= (row.floor as bigint);
  }

  /** Stands at the head from now on, and collects the files below it step by step. */
  #beginAnew(vault: VaultId, head: bigint, check: string): boolean {
    this.#database.transaction((write) => {
      write.run("DELETE FROM paths WHERE vault = ?", vault);
      write.run(
        `INSERT INTO follows (vault, seq, check_value) VALUES (?, 0, '')
         ON CONFLICT (vault) DO UPDATE SET seq = 0, check_value = ''`,
        vault,
      );
    });
    this.#target.set(vault, { seq: head, check });
    this.#collecting.set(vault, "");
    return head === 0n ? this.#collected(vault) : false;
  }

  readonly #target = new Map<VaultId, { readonly seq: bigint; readonly check: string }>();

  #collected(vault: VaultId): boolean {
    const target = this.#target.get(vault) ?? { seq: 0n, check: "" };
    this.#target.delete(vault);
    this.#collecting.delete(vault);
    this.#database.transaction((write) =>
      write.run(
        "UPDATE follows SET seq = ?, check_value = ? WHERE vault = ?",
        target.seq,
        target.check,
        vault,
      ),
    );
    // What was committed while it was collecting comes next.
    return false;
  }

  #collect(vault: VaultId, after: string): boolean {
    const rows = this.#journal.all(
      "SELECT file, path FROM files WHERE vault = ? AND file > ? ORDER BY file LIMIT ?",
      vault,
      after,
      STEP,
    );
    this.#put(vault, rows as unknown as readonly FoundPath[]);
    const last = rows.at(-1);
    if (last === undefined || rows.length < STEP) return this.#collected(vault);
    this.#collecting.set(vault, last.file as string);
    return false;
  }

  #takeEntries(vault: VaultId, at: bigint): boolean {
    const end = this.#journal.get(
      `SELECT max(seq) AS seq, count(*) AS n FROM
         (SELECT seq FROM entries WHERE vault = ? AND seq > ? ORDER BY seq LIMIT ?)`,
      vault,
      at,
      STEP,
    );
    const to = end?.seq as bigint | null | undefined;
    if (to === null || to === undefined) return true;
    const check = this.#journal.get(
      "SELECT check_value FROM positions WHERE vault = ? AND seq = ?",
      vault,
      to,
    );
    const rows = this.#journal.all(
      `SELECT f.file, f.path FROM files f WHERE f.vault = ? AND f.file IN (
         SELECT r.file FROM entry_revisions e
         JOIN revisions r ON r.vault = e.vault AND r.revision = e.revision
         WHERE e.vault = ? AND e.seq > ? AND e.seq <= ?)`,
      vault,
      vault,
      at,
      to,
    );
    this.#put(vault, rows as unknown as readonly FoundPath[], {
      seq: to,
      check: String(check?.check_value),
    });
    return Number(end?.n ?? 0n) < STEP;
  }

  #put(
    vault: VaultId,
    rows: readonly FoundPath[],
    standsAt: { readonly seq: bigint; readonly check: string } | null = null,
  ): void {
    this.#database.transaction((write) => {
      for (const { file, path: at } of rows) {
        write.run(
          `INSERT INTO paths (vault, file, path, folded) VALUES (?, ?, ?, ?)
           ON CONFLICT (vault, file) DO UPDATE SET path = excluded.path, folded = excluded.folded
           WHERE path <> excluded.path`,
          vault,
          file,
          at,
          foldPath(at),
        );
      }
      if (standsAt === null) return;
      write.run(
        "UPDATE follows SET seq = ?, check_value = ? WHERE vault = ?",
        standsAt.seq,
        standsAt.check,
        vault,
      );
    });
  }

  /** Files whose path holds the text, by path, those after a file. */
  find(
    vault: VaultId,
    text: string,
    after: { readonly path: string; readonly file: string } | null,
    limit: number,
  ): readonly FoundPath[] {
    const folded = foldPath(text);
    const place: readonly Param[] = [vault, after?.path ?? "", after?.file ?? ""];
    const { read } = this.#database;
    if ([...folded].length < TRIGRAM) {
      return read.all(
        `SELECT file, path FROM paths WHERE vault = ? AND (path, file) > (?, ?)
         AND instr(folded, ?) > 0 ORDER BY path, file LIMIT ?`,
        ...place,
        folded,
        limit,
      ) as unknown as readonly FoundPath[];
    }
    // A part that many names have fills the page at once, without putting them all in order.
    const near = read.all(
      `SELECT file, path FROM (
         SELECT file, path, folded FROM paths WHERE vault = ? AND (path, file) > (?, ?)
         ORDER BY path, file LIMIT ?)
       WHERE instr(folded, ?) > 0 ORDER BY path, file LIMIT ?`,
      ...place,
      IN_ORDER,
      folded,
      limit,
    );
    if (near.length >= limit) return near as unknown as readonly FoundPath[];
    return read.all(
      `SELECT p.file, p.path FROM parts CROSS JOIN paths p ON p.id = parts.rowid
       WHERE parts MATCH ? AND p.vault = ? AND (p.path, p.file) > (?, ?)
         AND instr(p.folded, ?) > 0
       ORDER BY p.path, p.file LIMIT ?`,
      trigramsOf(folded),
      ...place,
      folded,
      limit,
    ) as unknown as readonly FoundPath[];
  }
}

/** Names with each three letters of the text. Which of them has them in a row is looked at after. */
function trigramsOf(text: string): string {
  const letters = [...text];
  const parts = new Set<string>();
  for (let i = 0; i + TRIGRAM <= letters.length && parts.size < 24; i++) {
    parts.add(
      `"${letters
        .slice(i, i + TRIGRAM)
        .join("")
        .replaceAll('"', '""')}"`,
    );
  }
  return [...parts].join(" AND ");
}
