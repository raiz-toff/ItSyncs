/**
 * The step that brings the journal from the stand-in key rules to the real ones (spec 004, rule 13;
 * spec 003, section 3). A key says which paths are one file. The step writes the new key of every
 * stored path and never changes a path. It runs inside the transaction that opens the journal, after
 * the safety copy, so the journal is either wholly converted or exactly as it was.
 *
 * Rows are found by their path and their file, never by a key made again the old way: the old keys
 * depended on the engine that made them.
 */
import type { FileId, RevisionId, VaultId, VaultPath } from "@obsidockd/protocol";
import {
  KEY_RULES,
  type PathRefusal,
  pathKey,
  pathProblem,
  planKeyConversion,
} from "@obsidockd/sync-rules";
import { encodeRecord } from "./codec.js";
import type { Read, Row, Write } from "./database.js";
import { JournalUnusableError } from "./errors.js";

/** The rules that made the keys a journal holds. */
export interface StoredKeyRules {
  readonly version: number;
  readonly unicode: string;
}

/**
 * Two files whose names became one name under the real rules. The older one keeps its path. This one
 * waits for an ordinary move in the journal, which only the running server can make.
 */
export interface NameClash {
  readonly vault: VaultId;
  readonly file: FileId;
  /** Where the file was when the keys were converted. */
  readonly from: VaultPath;
  /** The free path beside it that the plan gave. */
  readonly to: VaultPath;
  /** The file that keeps the name. */
  readonly keeps: VaultPath;
  /**
   * `waiting`: the file is still at `from`. `moved`: it is at `to`. `gone`: it was deleted or moved
   * elsewhere since, so nothing is left to do.
   */
  readonly state: "waiting" | "moved" | "gone";
  /** The file's newest revision, which a move names as its base. */
  readonly latest: RevisionId;
}

/** What the conversion tells the owner. Each is a record of the journal's alerts. */
export type KeyConversionAlert =
  | {
      readonly kind: "name-refused";
      readonly vault: VaultId;
      readonly path: VaultPath;
      readonly reason: PathRefusal;
      readonly message: string;
    }
  | {
      readonly kind: "same-name-renamed";
      readonly vault: VaultId;
      readonly kept: VaultPath;
      readonly from: VaultPath;
      readonly to: VaultPath;
      readonly message: string;
    };

/** The conversion cannot be sure, so the journal stays exactly as it was. */
export class KeyConversionRefused extends JournalUnusableError {
  constructor(message: string) {
    super(message);
    this.name = "KeyConversionRefused";
  }
}

export const KEY_TABLES = `
CREATE TABLE key_rules (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL,
  unicode TEXT NOT NULL
);

CREATE TABLE name_clashes (
  vault TEXT NOT NULL,
  file TEXT NOT NULL,
  from_path TEXT NOT NULL,
  to_path TEXT NOT NULL,
  keeps_path TEXT NOT NULL,
  PRIMARY KEY (vault, file)
);
`;

export function createKeyTables(write: Write): void {
  for (const statement of KEY_TABLES.split(";")) {
    if (statement.trim() !== "") write.run(statement);
  }
}

/** Writes down that every key the journal holds is of the rules this server runs. */
export function recordKeyRules(write: Write): void {
  write.run(
    `INSERT INTO key_rules (id, version, unicode) VALUES (1, ?, ?)
     ON CONFLICT (id) DO UPDATE SET version = excluded.version, unicode = excluded.unicode`,
    KEY_RULES.version,
    KEY_RULES.unicode,
  );
}

export function storedKeyRules(read: Read): StoredKeyRules | null {
  const row = read.get("SELECT version, unicode FROM key_rules WHERE id = 1");
  return row === undefined ? null : { version: Number(row.version), unicode: String(row.unicode) };
}

const ROWS_AT_ONCE = 2_000;

/** Every row of a table, a part at a time, in the order the rows were added. */
function* rowsOf(write: Write, table: string, columns: string): Generator<Row> {
  let after = 0n;
  for (;;) {
    const rows = write.all(
      `SELECT rowid AS row_number, ${columns} FROM ${table}
       WHERE rowid > ? ORDER BY rowid LIMIT ${ROWS_AT_ONCE}`,
      after,
    );
    if (rows.length === 0) return;
    yield* rows;
    after = rows[rows.length - 1]?.row_number as bigint;
  }
}

const quoted = (text: string): string => JSON.stringify(text);

const WAY_OUT =
  "Start the version of the server that was running before, rename one of the two on any device, let it sync, and then start this version again.";

/** The live files of a vault, oldest first: the order in which a clash is decided. */
function liveFilesOf(write: Write, vault: VaultId): readonly Row[] {
  return write.all(
    `SELECT f.file, f.path FROM files f
     WHERE f.vault = ? AND f.state = 'live'
     ORDER BY (SELECT min(r.seq) FROM revisions r WHERE r.vault = f.vault AND r.file = f.file),
       f.rowid`,
    vault,
  );
}

/**
 * A file's name that is, by its new key, the folder of another file. The key rules never allow a
 * file inside a file, and no plan gives a way out of it, so the step refuses.
 */
function refuseFileInsideFile(vault: VaultId, paths: readonly string[]): void {
  const byKey = new Map<string, string>();
  for (const path of paths) byKey.set(pathKey(path), path);
  for (const path of paths) {
    const key = pathKey(path);
    for (let at = key.indexOf("/"); at >= 0; at = key.indexOf("/", at + 1)) {
      const above = byKey.get(key.slice(0, at));
      if (above === undefined) continue;
      throw new KeyConversionRefused(
        `the data cannot be brought to the new name rules: in the vault ${quoted(vault)} the file ${quoted(above)} has the same name as the folder that holds ${quoted(path)}, and a file and a folder cannot share a name. ${WAY_OUT}`,
      );
    }
  }
}

interface PlannedVault {
  readonly clashes: readonly {
    readonly file: FileId;
    readonly from: string;
    readonly to: string;
    readonly keeps: string;
  }[];
  readonly refused: readonly { readonly path: string; readonly reason: PathRefusal }[];
}

/** What becomes of a vault's live files. Throws, with nothing written, when it cannot be sure. */
function planVault(write: Write, vault: VaultId): PlannedVault {
  const live = liveFilesOf(write, vault);
  const fileAt = new Map<string, FileId>();
  for (const row of live) {
    const path = row.path as string;
    if (fileAt.has(path)) {
      throw new KeyConversionRefused(
        `the data cannot be brought to the new name rules: the vault ${quoted(vault)} holds two files at ${quoted(path)}, which no journal of this server should. Restore the data folder from a backup.`,
      );
    }
    fileAt.set(path, row.file as FileId);
  }
  const paths = [...fileAt.keys()];
  const plan = planKeyConversion(paths);
  const clashes: PlannedVault["clashes"][number][] = [];
  for (const clash of plan.clashes) {
    for (const move of clash.moves) {
      const problem = pathProblem(move.to);
      if (problem !== null) {
        throw new KeyConversionRefused(
          `the data cannot be brought to the new name rules: in the vault ${quoted(vault)} the files ${quoted(clash.keeps)} and ${quoted(move.from)} now count as one name, and no new name could be made for the second (${problem.reason}). ${WAY_OUT}`,
        );
      }
      clashes.push({
        file: fileAt.get(move.from) as FileId,
        from: move.from,
        to: move.to,
        keeps: clash.keeps,
      });
    }
  }
  // A file that waits for its move is judged at the path it moves to.
  const moved = new Map(clashes.map((clash) => [clash.from, clash.to]));
  refuseFileInsideFile(
    vault,
    paths.map((path) => moved.get(path) ?? path),
  );
  return {
    clashes,
    refused: plan.refused.map(({ path, problem }) => ({ path, reason: problem.reason })),
  };
}

/** The key of the file a conflict copy was made of, as the real rules make it. */
function copiedKey(old: string, paths: ReadonlySet<string> | undefined): string {
  const keys = new Set([...(paths ?? [])].map(pathKey));
  const [only] = keys;
  // A copy made of a path no file ever had has no stored path. The new key of an old key is the new
  // key of its path, because a key keeps every letter of its path but for case and form.
  return keys.size === 1 && only !== undefined ? only : pathKey(old);
}

export function refusedNameMessage(vault: string, path: string, reason: string): string {
  return `The file ${quoted(path)} in the vault ${quoted(vault)} has a name the new name rules do not take (${reason}). The file is kept on the server with its whole history, and nothing was changed. No device will sync it until it has another name: rename it on the device that holds it.`;
}

export function renamedMessage(vault: string, kept: string, from: string, to: string): string {
  return `In the vault ${quoted(vault)} the files ${quoted(kept)} and ${quoted(from)} had names that now count as one name, because some devices cannot tell them apart. The older file, ${quoted(kept)}, kept its name. The other was renamed to ${quoted(to)}. Nothing was lost, and every device shows the rename. You can give either file any other name.`;
}

/**
 * From version 3 to 4: the tables of the key rules, the new key of every stored path, the files that
 * now share a name, and a word to the owner about each name the rules refuse.
 */
export function convertKeys(write: Write, nowMs: number): void {
  createKeyTables(write);
  const vaults = write.all("SELECT vault FROM vaults ORDER BY vault").map((row) => row.vault);
  // Every vault is planned before the first key is written.
  const plans = new Map<VaultId, PlannedVault>();
  for (const vault of vaults as VaultId[]) plans.set(vault, planVault(write, vault));

  // The paths a file had under each key it was stored with, for the files copies were made of.
  const copied = new Set<string>();
  const nameOf = (vault: unknown, file: unknown): string => `${vault}\u0000${file}`;
  for (const row of write.all(
    "SELECT DISTINCT vault, copy_of_file FROM files WHERE copy_of_file IS NOT NULL",
  )) {
    copied.add(nameOf(row.vault, row.copy_of_file));
  }
  const pathsUnder = new Map<string, Set<string>>();
  for (const row of rowsOf(write, "revisions", "vault, revision, file, path, canonical_key")) {
    const path = row.path as string;
    const stored = row.canonical_key as string;
    const name = nameOf(row.vault, row.file);
    if (copied.has(name)) {
      const under = `${name}\u0000${stored}`;
      const known = pathsUnder.get(under);
      if (known === undefined) pathsUnder.set(under, new Set([path]));
      else known.add(path);
    }
    const key = pathKey(path);
    if (key === stored) continue;
    write.run(
      "UPDATE revisions SET canonical_key = ? WHERE vault = ? AND revision = ?",
      key,
      row.vault as string,
      row.revision as string,
    );
  }
  for (const row of rowsOf(
    write,
    "files",
    "vault, file, path, canonical_key, copy_of_file, copy_of_key",
  )) {
    const key = pathKey(row.path as string);
    const copyKey =
      row.copy_of_key === null
        ? null
        : copiedKey(
            row.copy_of_key as string,
            pathsUnder.get(`${nameOf(row.vault, row.copy_of_file)}\u0000${row.copy_of_key}`),
          );
    if (key === row.canonical_key && copyKey === row.copy_of_key) continue;
    write.run(
      "UPDATE files SET canonical_key = ?, copy_of_key = ? WHERE vault = ? AND file = ?",
      key,
      copyKey,
      row.vault as string,
      row.file as string,
    );
  }

  for (const [vault, plan] of plans) {
    for (const clash of plan.clashes) {
      write.run(
        `INSERT INTO name_clashes (vault, file, from_path, to_path, keeps_path)
         VALUES (?, ?, ?, ?, ?)`,
        vault,
        clash.file,
        clash.from,
        clash.to,
        clash.keeps,
      );
    }
    for (const { path, reason } of plan.refused) {
      const alert: KeyConversionAlert = {
        kind: "name-refused",
        vault,
        path: path as VaultPath,
        reason,
        message: refusedNameMessage(vault, path, reason),
      };
      write.run("INSERT INTO alerts (at, record) VALUES (?, ?)", nowMs, encodeRecord(alert));
    }
  }
  recordKeyRules(write);
}

/** The files that share a name since the conversion, each as it stands now. */
export function nameClashes(read: Read): readonly NameClash[] {
  return read
    .all(
      `SELECT c.vault, c.file, c.from_path, c.to_path, c.keeps_path, f.path, f.state, f.latest
       FROM name_clashes c LEFT JOIN files f ON f.vault = c.vault AND f.file = c.file
       ORDER BY c.rowid`,
    )
    .map((row) => {
      const live = row.state === "live";
      const state = !live
        ? "gone"
        : row.path === row.from_path
          ? "waiting"
          : row.path === row.to_path
            ? "moved"
            : "gone";
      return {
        vault: row.vault as VaultId,
        file: row.file as FileId,
        from: row.from_path as VaultPath,
        to: row.to_path as VaultPath,
        keeps: row.keeps_path as VaultPath,
        state,
        latest: (row.latest ?? "") as RevisionId,
      };
    });
}

/** Ends a clash, and tells the owner in the same transaction when a word is given. */
export function endNameClash(
  write: Write,
  clash: Pick<NameClash, "vault" | "file">,
  alert: KeyConversionAlert | null,
  nowMs: number,
): void {
  write.run("DELETE FROM name_clashes WHERE vault = ? AND file = ?", clash.vault, clash.file);
  if (alert !== null) {
    write.run("INSERT INTO alerts (at, record) VALUES (?, ?)", nowMs, encodeRecord(alert));
  }
}
