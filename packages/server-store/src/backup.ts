/**
 * A backup of the whole data folder, made while the server runs (spec 003, section 4.1).
 *
 * The order is what makes it whole. The removal of contents is paused. Then the restore evidence is
 * copied, then the journal as it is at one moment, then the admin data, then every content the copied
 * journal names. A content's file is flushed before the journal names it, and none is removed
 * meanwhile, so the copied journal never points at a content the backup lacks.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { backup as copyPages } from "node:sqlite";
import type { ContentHash, VaultId } from "@obsidockd/protocol";
import {
  breathe,
  copyMeasured,
  type Measured,
  readMeasured,
  writeNewFile,
} from "./checked-copy.js";
import { DATA_DATABASES, type DataDatabase, flushFileAt, SAFETY_AREA } from "./data-folder.js";
import { Connection } from "./database.js";
import { EVIDENCE_AREA } from "./evidence.js";
import { BLOB_AREA, blobName, JOURNAL_AREA, VAULT_AREA } from "./names.js";
import type { SqliteServerStore } from "./store.js";
import { TarWriter } from "./tar.js";

export const BACKUP_LIST = "obsidockd-backup.json";
export const BACKUP_FORMAT = 1;
/** A backup with this at the end of its name is not finished, or was given up. */
export const PARTIAL = ".partial";
/** The folders of a data folder that hold its data. */
export const DATA_AREAS = [JOURNAL_AREA, BLOB_AREA, VAULT_AREA, EVIDENCE_AREA] as const;

/** Files up to this size are read once, into memory. Larger ones are read twice. */
const IN_MEMORY = 16 << 20;
/** Pages copied before others get their turn. */
const PAGES_AT_ONCE = 2048;
const PATHS_NAMED = 5;

export interface BackupFile {
  /** Below the backup, with `/`: the same name as in the data folder. */
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

export interface BackupDatabase {
  readonly name: DataDatabase["name"];
  readonly file: string;
  readonly version: number;
}

export interface BackupVault {
  readonly vault: string;
  /** The position of the newest change, as text. */
  readonly head: string;
  readonly files: number;
  readonly deletedFiles: number;
  readonly versions: number;
  readonly contents: number;
  readonly contentBytes: number;
}

/** A content the server itself no longer has whole, so no backup can hold it. */
export interface LostContent {
  readonly vault: string;
  readonly hash: string;
  readonly damage: "missing" | "corrupt";
  /** Some of the paths a version with this content had. */
  readonly paths: readonly string[];
}

/** The list a backup carries: what it holds and how each file is checked. */
export interface BackupList {
  readonly kind: "obsidockd-backup";
  readonly format: number;
  readonly createdAt: string;
  /** The version of the server that made it. */
  readonly server: string;
  readonly databases: readonly BackupDatabase[];
  readonly vaults: readonly BackupVault[];
  readonly files: readonly BackupFile[];
  readonly notCopied: readonly LostContent[];
}

export type BackupRefusal =
  | "target-taken"
  | "target-inside-data"
  | "backup-running"
  | "damaged"
  | "newer-backup"
  | "target-in-use"
  | "target-not-empty"
  | "target-not-a-data-folder"
  | "no-such-vault";

/** A backup, a restore or an export that was not begun, or was stopped, with nothing lost. */
export class DataSafetyRefusal extends Error {
  readonly refusal: BackupRefusal;
  /** One line for each thing found. */
  readonly details: readonly string[];

  constructor(refusal: BackupRefusal, message: string, details: readonly string[] = []) {
    super(message);
    this.name = "DataSafetyRefusal";
    this.refusal = refusal;
    this.details = details;
  }
}

export interface BackupProgress {
  readonly phase: "databases" | "contents" | "finishing";
  readonly done: number;
  readonly total: number;
}

export interface BackupOptions {
  /** A folder, or one file when the name ends in `.tar`. It must not be there yet. */
  readonly to: string;
  /** The version of the server, for the list. */
  readonly server: string;
  readonly nowMs?: () => number;
  readonly onProgress?: (progress: BackupProgress) => void;
  /** Called after the journal is copied and before the contents are, so a test can write there. */
  readonly afterJournal?: () => void | Promise<void>;
  /** How many pages of a database are copied before others get their turn. */
  readonly pagesAtOnce?: number;
}

export interface BackupReport {
  readonly to: string;
  readonly form: "folder" | "archive";
  readonly createdAt: string;
  readonly files: number;
  readonly bytes: number;
  readonly vaults: readonly BackupVault[];
  readonly notCopied: readonly LostContent[];
  /** Files in the data folder that differ from what the server holds, which wait for the owner. */
  readonly findings: number;
  readonly tookMs: number;
}

/** Where a backup's files go: a folder, or one archive. */
interface Sink {
  /** A file that is on the disk. */
  addFile(name: string, from: string, size: number): Measured;
  addBytes(name: string, bytes: Uint8Array): Measured;
  bytes(): number;
  /** Flushes everything and gives the backup its final name. */
  finish(target: string): void;
  abandon(): void;
}

function folderSink(partial: string): Sink {
  let bytes = 0;
  const at = (name: string): string => path.join(partial, ...name.split("/"));
  return {
    addFile: (name, from) => {
      const measured = copyMeasured(from, at(name));
      bytes += measured.size;
      return measured;
    },
    addBytes: (name, content) => {
      const measured = writeNewFile(at(name), content);
      bytes += measured.size;
      return measured;
    },
    bytes: () => bytes,
    finish: (target) => renameSync(partial, target),
    abandon: () => {},
  };
}

function archiveSink(partial: string, atMs: number): Sink {
  const tar = new TarWriter(partial, atMs);
  return {
    addFile: (name, from, size) => {
      let measured: Measured | null = null;
      tar.add(name, size, (write) => {
        measured = readMeasured(from, write);
      });
      return measured as unknown as Measured;
    },
    addBytes: (name, content) => {
      tar.add(name, content.length, (write) => write(content));
      return measure(content);
    },
    bytes: () => tar.bytes,
    finish: (target) => {
      tar.end();
      renameSync(partial, target);
    },
    abandon: () => tar.abandon(),
  };
}

function measure(content: Uint8Array): Measured {
  return { size: content.length, sha256: createHash("sha256").update(content).digest("hex") };
}

/**
 * Copies a database as it is at one moment, while others write to it. The read snapshot is held for
 * the whole copy, so the copy is of that one moment however long it takes.
 */
async function snapshotDatabase(from: string, to: string, rate: number): Promise<void> {
  const source = new Connection(from, { readOnly: true, timeout: 5000 });
  try {
    source.exec("BEGIN");
    source.prepare("SELECT count(*) FROM sqlite_schema").get();
    await copyPages(source, to, { rate });
    source.exec("COMMIT");
  } finally {
    source.close();
  }
}

/** Makes the copy one plain file, and checks it. Returns its version. */
function settleCopy(file: string, change: (run: (sql: string) => void) => void): number {
  const copy = new Connection(file, { timeout: 5000 });
  try {
    // One file with nothing beside it, whatever the mode of the database it was copied from.
    copy.exec("PRAGMA journal_mode = DELETE");
    change((sql) => copy.exec(sql));
    const check = copy.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    if (check.integrity_check !== "ok") {
      throw new Error(`the copy of ${path.basename(file)} did not come out whole`);
    }
    const version = copy.prepare("PRAGMA user_version").get() as { user_version: number };
    return Number(version.user_version);
  } finally {
    copy.close();
  }
}

type Row = Record<string, unknown>;

/** What the copied journal says of each vault, and every content it names. */
function readJournalCopy(file: string): {
  vaults: BackupVault[];
  contents: { vault: VaultId; hash: ContentHash; size: number }[];
  pathsOf: (vault: string, hash: string) => string[];
  close: () => void;
} {
  const copy = new Connection(file, { readOnly: true });
  const all = (sql: string, ...params: string[]): Row[] =>
    copy.prepare(sql).all(...params) as Row[];
  const count = (sql: string, vault: string): number =>
    Number((copy.prepare(sql).get(vault) as Row | undefined)?.n ?? 0);
  const vaults = all("SELECT vault, head FROM vaults ORDER BY vault").map((row) => {
    const vault = row.vault as string;
    return {
      vault,
      head: String(row.head),
      files: count("SELECT count(*) AS n FROM files WHERE vault = ? AND state = 'live'", vault),
      deletedFiles: count(
        "SELECT count(*) AS n FROM files WHERE vault = ? AND state <> 'live'",
        vault,
      ),
      versions: count("SELECT count(*) AS n FROM revisions WHERE vault = ?", vault),
      contents: count("SELECT count(*) AS n FROM blobs WHERE vault = ?", vault),
      contentBytes: count("SELECT coalesce(sum(size), 0) AS n FROM blobs WHERE vault = ?", vault),
    };
  });
  const contents = all("SELECT vault, hash, size FROM blobs ORDER BY vault, hash").map((row) => ({
    vault: row.vault as VaultId,
    hash: row.hash as ContentHash,
    size: Number(row.size),
  }));
  return {
    vaults,
    contents,
    pathsOf: (vault, hash) =>
      all(
        `SELECT DISTINCT path FROM revisions WHERE vault = ? AND hash = ? ORDER BY path LIMIT ${PATHS_NAMED}`,
        vault,
        hash,
      ).map((row) => row.path as string),
    close: () => copy.close(),
  };
}

function isInside(folder: string, target: string): boolean {
  const relative = path.relative(folder, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function refuseTarget(directory: string, target: string): void {
  if (existsSync(target)) {
    throw new DataSafetyRefusal(
      "target-taken",
      `${target} is there already. A backup never writes over anything: give a name that is not taken`,
    );
  }
  const inside = [...DATA_AREAS, SAFETY_AREA].some((area) =>
    isInside(path.join(directory, area), target),
  );
  if (inside || target === directory) {
    throw new DataSafetyRefusal(
      "target-inside-data",
      `${target} is inside the server's own data. Give a place outside the folders db, blobs, vaults and evidence`,
    );
  }
}

const running = new WeakSet<SqliteServerStore>();

/**
 * Makes a complete backup of the store's data folder while the store is in use. Throws a
 * `DataSafetyRefusal` with nothing written when the target is taken. What it writes carries a name
 * ending in `.partial` until it is whole.
 */
export async function createBackup(
  store: SqliteServerStore,
  options: BackupOptions,
): Promise<BackupReport> {
  const nowMs = options.nowMs ?? Date.now;
  const started = nowMs();
  const target = path.resolve(options.to);
  const form = target.toLowerCase().endsWith(".tar") ? "archive" : "folder";
  refuseTarget(store.directory, target);
  if (running.has(store)) {
    throw new DataSafetyRefusal(
      "backup-running",
      "another backup is being made right now. Wait until it has ended",
    );
  }
  running.add(store);
  const partial = `${target}${PARTIAL}`;
  // Only an unfinished backup carries this name, so what is there was given up.
  const work = `${target}${PARTIAL}-work`;
  let release: (() => void) | null = null;
  let sink: Sink | null = null;
  try {
    // Inside the try: a place the server cannot write to must not leave this store marked as busy.
    for (const leftover of [partial, work]) rmSync(leftover, { recursive: true, force: true });
    mkdirSync(path.dirname(target), { recursive: true });
    release = store.holdContent();
    mkdirSync(work, { recursive: true, mode: 0o700 });
    if (form === "folder") mkdirSync(partial, { mode: 0o700 });
    sink = form === "folder" ? folderSink(partial) : archiveSink(partial, started);
    const files: BackupFile[] = [];
    const databases: BackupDatabase[] = [];
    let journalCopy: string | null = null;

    for (const [index, database] of DATA_DATABASES.entries()) {
      options.onProgress?.({ phase: "databases", done: index, total: DATA_DATABASES.length });
      const from = path.join(store.directory, ...database.file.split("/"));
      if (!existsSync(from) || statSync(from).size === 0) continue;
      const copy = path.join(work, `${database.name}.sqlite`);
      await snapshotDatabase(from, copy, options.pagesAtOnce ?? PAGES_AT_ONCE);
      const version = settleCopy(copy, (run) => {
        // The pieces of an unfinished upload are not in a backup, so its record is not either.
        if (database.name === "journal") run("DELETE FROM uploads WHERE complete = 0");
      });
      flushFileAt(copy);
      databases.push({ name: database.name, file: database.file, version });
      if (database.name === "journal") {
        journalCopy = copy;
        await options.afterJournal?.();
      } else {
        files.push({
          name: database.file,
          ...sink.addFile(database.file, copy, statSync(copy).size),
        });
      }
      await breathe();
    }
    if (journalCopy === null) throw new Error("the data folder has no journal");
    const journal = DATA_DATABASES.find(({ name }) => name === "journal") as DataDatabase;
    files.push({
      name: journal.file,
      ...sink.addFile(journal.file, journalCopy, statSync(journalCopy).size),
    });

    const read = readJournalCopy(journalCopy);
    const notCopied: LostContent[] = [];
    let vaults: BackupVault[];
    try {
      vaults = read.vaults;
      for (const [index, content] of read.contents.entries()) {
        if (index % 64 === 0) {
          options.onProgress?.({ phase: "contents", done: index, total: read.contents.length });
          await breathe();
        }
        const name = blobName(content.vault, content.hash);
        const damage = copyContent(sink, store.directory, name, content);
        if (damage === null) {
          files.push({ name, size: content.size, sha256: content.hash.slice("sha256:".length) });
        } else {
          const { vault, hash } = content;
          notCopied.push({ vault, hash, damage, paths: read.pathsOf(vault, hash) });
        }
      }
    } finally {
      read.close();
    }

    options.onProgress?.({ phase: "finishing", done: 0, total: 1 });
    const createdAt = new Date(started).toISOString();
    const list: BackupList = {
      kind: "obsidockd-backup",
      format: BACKUP_FORMAT,
      createdAt,
      server: options.server,
      databases,
      vaults,
      files,
      notCopied,
    };
    sink.addBytes(BACKUP_LIST, Buffer.from(`${JSON.stringify(list, null, 1)}\n`, "utf8"));
    sink.finish(target);
    // As large as the backup is on the disk: the whole file, or all the files of the folder.
    const bytes = sink.bytes();
    sink = null;
    rmSync(work, { recursive: true, force: true });
    return {
      to: target,
      form,
      createdAt,
      files: files.length,
      bytes,
      vaults,
      notCopied,
      findings: vaults.reduce(
        (sum, { vault }) => sum + store.openFindings(vault as VaultId).length,
        0,
      ),
      tookMs: nowMs() - started,
    };
  } catch (error) {
    sink?.abandon();
    // What was written is not a backup. Nothing but this call made it.
    for (const leftover of [partial, work]) {
      rmSync(leftover, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    throw error;
  } finally {
    release?.();
    running.delete(store);
  }
}

/** Copies one content and checks it against its own name. Returns what is wrong with it, or null. */
function copyContent(
  sink: Sink,
  directory: string,
  name: string,
  content: { readonly hash: ContentHash; readonly size: number },
): "missing" | "corrupt" | null {
  const from = path.join(directory, ...name.split("/"));
  const wanted = content.hash.slice("sha256:".length);
  let size: number;
  try {
    size = statSync(from).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
  if (size !== content.size) return "corrupt";
  if (size <= IN_MEMORY) {
    const pieces: Buffer[] = [];
    const read = readMeasured(from, (bytes) => pieces.push(Buffer.from(bytes)));
    if (read.sha256 !== wanted || read.size !== size) return "corrupt";
    sink.addBytes(name, Buffer.concat(pieces));
    return null;
  }
  if (readMeasured(from).sha256 !== wanted) return "corrupt";
  const copied = sink.addFile(name, from, size);
  // A content never changes. One that did, between two reads, is a failing disk.
  if (copied.sha256 !== wanted) throw new Error(`${from} changed while it was copied`);
  return null;
}
