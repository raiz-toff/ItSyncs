/** The check of a backup, and the restore of one into a data folder (spec 003, 4.2 and 4.3). */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ContentHash, VaultId, VaultPath } from "@obsidockd/protocol";
import {
  BACKUP_FORMAT,
  BACKUP_LIST,
  type BackupDatabase,
  type BackupList,
  DATA_AREAS,
  DataSafetyRefusal,
  PARTIAL,
} from "./backup.js";
import {
  filesBelow,
  Measure,
  NewFile,
  readMeasured,
  sizeWords,
  writeNewFile,
} from "./checked-copy.js";
import {
  DATA_DATABASES,
  JOURNAL_FILE,
  newStampedFolder,
  RESTORE_MARK,
  SAFETY_AREA,
} from "./data-folder.js";
import { Connection, DirectoryLock } from "./database.js";
import { BLOB_AREA, blobName, diskProblem, JOURNAL_AREA, plainName, VAULT_AREA } from "./names.js";
import { readTar, TarDamagedError } from "./tar.js";

const SAFE_NAME = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*$/;
const CONTENT_NAME = /^blobs\/[^/]+\/sha256\/[0-9a-f]{2}\/[0-9a-f]{2}\/([0-9a-f]{64})$/;
/** At most this many lines say what is wrong. The rest are counted. */
const PROBLEMS_TOLD = 20;
/** Folders that may be in a folder a restore takes as empty. */
const NOT_DATA = new Set(["backups", "lost+found"]);

interface Entry {
  readonly name: string;
  readonly size: number;
  read(take: (bytes: Uint8Array) => void): void;
}

/** Goes through a backup's files in order. Throws `TarDamagedError` for an archive that is cut off. */
function scanBackup(from: string, each: (entry: Entry) => void): void {
  if (statSync(from).isDirectory()) {
    for (const name of filesBelow(from)) {
      const file = path.join(from, ...name.split("/"));
      each({ name, size: statSync(file).size, read: (take) => void readMeasured(file, take) });
    }
    return;
  }
  readTar(from, each);
}

export interface VerifyReport {
  readonly from: string;
  readonly form: "folder" | "archive";
  readonly ok: boolean;
  /** One line for each thing that is wrong. Empty when the backup is whole. */
  readonly problems: readonly string[];
  /** The backup's own list, when it could be read. */
  readonly list: BackupList | null;
  readonly files: number;
  readonly bytes: number;
}

function parseList(bytes: Buffer): BackupList | string {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    return `${BACKUP_LIST} cannot be read: it is damaged`;
  }
  const list = value as Partial<BackupList> | null;
  if (list === null || typeof list !== "object" || list.kind !== "obsidockd-backup") {
    return `${BACKUP_LIST} is not the list of an ItSyncs backup`;
  }
  if (typeof list.format !== "number" || list.format > BACKUP_FORMAT) {
    return `this backup has format ${String(list.format)}, and this server reads format ${BACKUP_FORMAT}. Use the server version that made it, or a newer one`;
  }
  const whole =
    Array.isArray(list.files) &&
    Array.isArray(list.databases) &&
    Array.isArray(list.vaults) &&
    Array.isArray(list.notCopied) &&
    list.files.every(
      (file) =>
        typeof file?.name === "string" &&
        Number.isSafeInteger(file.size) &&
        typeof file.sha256 === "string",
    );
  return whole ? (list as BackupList) : `${BACKUP_LIST} is damaged: parts of it are missing`;
}

/** Opens a copy of a database of the backup and says what is wrong with it. */
function checkDatabase(file: string, database: BackupDatabase): string[] {
  let copy: InstanceType<typeof Connection> | null = null;
  try {
    copy = new Connection(file, { readOnly: true });
    const check = copy.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    if (check.integrity_check !== "ok") return [`${database.file} is damaged inside`];
    const version = copy.prepare("PRAGMA user_version").get() as { user_version: number };
    if (Number(version.user_version) !== database.version) {
      return [`${database.file} has another version than the list says`];
    }
    return [];
  } catch {
    return [`${database.file} is not a database any more: it is damaged`];
  } finally {
    if (copy?.isOpen) copy.close();
  }
}

/** The contents the journal names that the backup neither holds nor lists as lost. */
function contentsLacking(journal: string, list: BackupList, held: ReadonlySet<string>): string[] {
  const lost = new Set(list.notCopied.map(({ vault, hash }) => `${vault}\u0000${hash}`));
  const copy = new Connection(journal, { readOnly: true });
  try {
    const rows = copy.prepare("SELECT vault, hash FROM blobs").all() as {
      vault: string;
      hash: string;
    }[];
    return rows
      .filter(({ vault, hash }) => !lost.has(`${vault}\u0000${hash}`))
      .map(({ vault, hash }) => blobName(vault as VaultId, hash as ContentHash))
      .filter((name) => !held.has(name))
      .map((name) => `the journal names a content the backup lacks: ${name}`);
  } catch {
    return [];
  } finally {
    copy.close();
  }
}

/**
 * Reads a whole backup and changes nothing. It is whole when its list is there, every listed file is
 * there with its size and SHA-256, nothing else is there, every database passes SQLite's own check,
 * and every content the journal names is in it under the name of its own hash.
 */
export function verifyBackup(from: string, options: VerifyOptions = {}): VerifyReport {
  const source = path.resolve(from);
  const none = (problem: string): VerifyReport => ({
    from: source,
    form: "folder",
    ok: false,
    problems: [problem],
    list: null,
    files: 0,
    bytes: 0,
  });
  if (!existsSync(source)) return none(`there is nothing at ${source}`);
  if (source.endsWith(PARTIAL)) {
    return none(`${source} is a backup that was never finished. Make a new one`);
  }
  // The databases are opened as copies, so that not even SQLite touches the backup. The copies go
  // where there is room: a container's own temporary folder may hold a few megabytes only.
  const places = [...new Set([tmpdir(), path.dirname(source), ...(options.scratch ?? [])])];
  for (const place of places) {
    let scratch: string;
    try {
      scratch = mkdtempSync(path.join(place, "itsyncs-check-"));
    } catch {
      continue;
    }
    try {
      return verifyWith(source, scratch);
    } catch (error) {
      if (!(error instanceof NoRoom)) throw error;
    } finally {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
  return none(
    `the databases in the backup could not be checked, because there is no room for a copy of them in ${places.join(" or ")}. Free some space there and check again. The backup itself was not touched`,
  );
}

export interface VerifyOptions {
  /** More folders that may hold the copies of the databases for the time of the check. */
  readonly scratch?: readonly string[];
}

/** The folder for the copies cannot hold them. */
class NoRoom extends Error {}

const NO_ROOM = new Set(["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS", "ENOENT"]);

function orNoRoom<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (NO_ROOM.has((error as NodeJS.ErrnoException).code ?? "")) throw new NoRoom();
    throw error;
  }
}

function verifyWith(source: string, scratch: string): VerifyReport {
  const form = statSync(source).isDirectory() ? "folder" : "archive";
  const problems: string[] = [];
  const seen = new Map<string, { size: number; sha256: string }>();
  const databaseNames = new Set(DATA_DATABASES.map(({ file }) => file));
  let listBytes: Buffer | null = null;
  let bytes = 0;
  try {
    scanBackup(source, (entry) => {
      const { name } = entry;
      if (!SAFE_NAME.test(name) || name.split("/").some((part) => part === "..")) {
        problems.push(`a file with a name no backup has: ${name}`);
        return;
      }
      if (seen.has(name)) {
        problems.push(`${name} is there twice`);
        return;
      }
      const pieces: Buffer[] = [];
      const keep = name === BACKUP_LIST;
      const copy = databaseNames.has(name)
        ? orNoRoom(() => new NewFile(path.join(scratch, name.replaceAll("/", "_"))))
        : null;
      let measured: { size: number; sha256: string };
      try {
        const hash = new Measure();
        entry.read((piece) => {
          hash.take(piece);
          if (keep) pieces.push(Buffer.from(piece));
          if (copy !== null) orNoRoom(() => copy.write(piece));
        });
        measured = hash.end();
      } finally {
        copy?.end();
      }
      if (keep) listBytes = Buffer.concat(pieces);
      seen.set(name, measured);
      bytes += measured.size;
    });
  } catch (error) {
    if (!(error instanceof TarDamagedError)) throw error;
    problems.push(`the archive is damaged: ${error.message}`);
  }
  if (listBytes === null) {
    problems.push(
      `${BACKUP_LIST} is missing, so this is not a finished backup, or a part of it is lost`,
    );
    return { from: source, form, ok: false, problems, list: null, files: seen.size, bytes };
  }
  const parsed = parseList(listBytes);
  if (typeof parsed === "string") {
    problems.push(parsed);
    return { from: source, form, ok: false, problems, list: null, files: seen.size, bytes };
  }
  const listed = new Set<string>([BACKUP_LIST]);
  for (const file of parsed.files) {
    listed.add(file.name);
    const found = seen.get(file.name);
    if (found === undefined) problems.push(`${file.name} is missing`);
    else if (found.size !== file.size || found.sha256 !== file.sha256) {
      problems.push(`${file.name} is changed: its bytes are not the ones that were backed up`);
    }
    const content = CONTENT_NAME.exec(file.name);
    if (content !== null && content[1] !== file.sha256) {
      problems.push(`${file.name} is listed under a name that is not its own hash`);
    }
  }
  for (const name of seen.keys()) {
    if (!listed.has(name)) problems.push(`${name} is in the backup and not in its list`);
  }
  const whole = problems.length === 0;
  for (const database of parsed.databases) {
    const copy = path.join(scratch, database.file.replaceAll("/", "_"));
    if (!existsSync(copy)) {
      if (whole) problems.push(`${database.file} is missing`);
      continue;
    }
    // A file that is changed is told already. Its inside is looked at only when its bytes are right.
    if (whole) problems.push(...checkDatabase(copy, database));
  }
  const journal = path.join(scratch, `${JOURNAL_AREA}_${JOURNAL_FILE}`);
  if (!parsed.databases.some(({ name }) => name === "journal")) {
    problems.push("the backup holds no journal");
  } else if (problems.length === 0) {
    problems.push(...contentsLacking(journal, parsed, new Set(seen.keys())));
  }
  return {
    from: source,
    form,
    ok: problems.length === 0,
    problems: shortened(problems),
    list: parsed,
    files: seen.size,
    // As large as the backup is on the disk, which is what the backup itself said.
    bytes: form === "archive" ? statSync(source).size : bytes,
  };
}

function shortened(problems: readonly string[]): readonly string[] {
  if (problems.length <= PROBLEMS_TOLD) return problems;
  const more = problems.length - PROBLEMS_TOLD;
  return [...problems.slice(0, PROBLEMS_TOLD), `and ${more} more of the same kind`];
}

export interface RestoreOptions {
  /** A backup: a folder, or a `.tar` file. */
  readonly from: string;
  /** The data folder to make. It must be empty or new, unless `replace` is true. */
  readonly to: string;
  /** Moves the data that is there into a folder beside the restored one, and deletes nothing. */
  readonly replace?: boolean;
  readonly nowMs?: () => number;
  readonly onProgress?: (done: number, total: number) => void;
}

export interface NoteNotWritten {
  readonly vault: string;
  readonly path: string;
  readonly why: "name" | "content";
}

export interface RestoreReport {
  readonly to: string;
  readonly list: BackupList;
  readonly files: number;
  /** As large as the backup is on the disk. */
  readonly bytes: number;
  /** Where the data that was there before is now, or null when there was none. */
  readonly replacedInto: string | null;
  /** How many notes were written as plain files below `vaults/`. */
  readonly notes: number;
  /** Notes this computer cannot hold as a plain file. The server lists them for the owner. */
  readonly notWritten: readonly NoteNotWritten[];
  /** Databases of an older version, which the next start of the server brings forward. */
  readonly older: readonly BackupDatabase[];
}

function inUse(target: string): boolean {
  const journal = path.join(target, JOURNAL_AREA);
  if (!existsSync(journal)) return false;
  const lock = DirectoryLock.take(path.join(journal, ".obsidockd-lock"));
  if (lock === null) return true;
  lock.release();
  return false;
}

/** What the target folder is, for a restore. */
function lookAtTarget(target: string): "free" | "data" | "other" {
  if (!existsSync(target)) return "free";
  if (!statSync(target).isDirectory()) return "other";
  const names = readdirSync(target);
  const marked = names.includes(RESTORE_MARK);
  const isData = existsSync(path.join(target, JOURNAL_AREA, JOURNAL_FILE));
  if (marked || isData) return "data";
  return names.every((name) => NOT_DATA.has(name)) ? "free" : "other";
}

function refuseNewer(list: BackupList): BackupDatabase[] {
  const older: BackupDatabase[] = [];
  const newer: string[] = [];
  for (const database of list.databases) {
    const known = DATA_DATABASES.find(({ name }) => name === database.name);
    if (known === undefined || database.version > known.version) {
      newer.push(
        `${database.file} has version ${database.version}, and this server knows version ${known?.version ?? "none"}`,
      );
    } else if (database.version < known.version) older.push(database);
  }
  if (newer.length > 0) {
    throw new DataSafetyRefusal(
      "newer-backup",
      `this backup was made by a newer server (${list.server}) than this one. Nothing was changed. Restore it with that version of the server, or a newer one`,
      newer,
    );
  }
  return older;
}

const MARK_WORDS = [
  "A restore of an ItSyncs backup into this folder has begun and has not finished.",
  "",
  "No server starts from this folder while this file is here. Run the same restore again, with",
  "--replace. Nothing of the backup is harmed by that.",
  "",
].join("\n");

/**
 * Writes a backup into a data folder a server starts from. The backup is checked first, and a damaged
 * one is refused before anything is written. Nothing is ever deleted: with `replace`, what was in the
 * folder is moved into `replaced-<time>` inside it.
 */
export function restoreBackup(options: RestoreOptions): RestoreReport {
  const nowMs = options.nowMs ?? Date.now;
  const target = path.resolve(options.to);
  const checked = verifyBackup(options.from, {
    scratch: existsSync(target) && statSync(target).isDirectory() ? [target] : [],
  });
  if (!checked.ok || checked.list === null) {
    throw new DataSafetyRefusal(
      "damaged",
      `the backup at ${checked.from} is damaged, so nothing was restored and nothing was changed. Use another backup`,
      checked.problems,
    );
  }
  const list = checked.list;
  const older = refuseNewer(list);
  if (inUse(target)) {
    throw new DataSafetyRefusal(
      "target-in-use",
      `a server is running on ${target}. Nothing was changed. Stop that server first, then run the restore again`,
    );
  }
  const found = lookAtTarget(target);
  if (found === "other") {
    throw new DataSafetyRefusal(
      "target-not-a-data-folder",
      `${target} holds other things and is not an ItSyncs data folder. Nothing was changed. Give an empty folder, or a name that is not taken`,
    );
  }
  if (found === "data" && options.replace !== true) {
    throw new DataSafetyRefusal(
      "target-not-empty",
      `${target} already holds the data of a server. Nothing was changed. To restore over it, add --replace: what is there now is then moved into a folder named replaced-<time> inside it, and nothing is deleted`,
    );
  }
  mkdirSync(target, { recursive: true });
  const mark = path.join(target, RESTORE_MARK);
  let replacedInto: string | null = null;
  if (found === "data") {
    rmSync(mark, { force: true });
    const aside = [...DATA_AREAS, SAFETY_AREA].filter((area) =>
      existsSync(path.join(target, area)),
    );
    if (aside.length > 0) {
      replacedInto = newStampedFolder(target, nowMs(), "replaced-");
      mkdirSync(replacedInto);
      for (const area of aside) renameSync(path.join(target, area), path.join(replacedInto, area));
    }
  }
  writeNewFile(mark, Buffer.from(MARK_WORDS, "utf8"));
  mkdirSync(path.join(target, JOURNAL_AREA), { recursive: true, mode: 0o700 });
  const lock = DirectoryLock.take(path.join(target, JOURNAL_AREA, ".obsidockd-lock"));
  if (lock === null) {
    throw new DataSafetyRefusal("target-in-use", `a server has just started on ${target}. Stop it`);
  }
  try {
    const wanted = new Map(list.files.map((file) => [file.name, file]));
    let done = 0;
    scanBackup(checked.from, (entry) => {
      const file = wanted.get(entry.name);
      if (file === undefined) return;
      const written = new NewFile(path.join(target, ...entry.name.split("/")));
      let measured: { size: number; sha256: string };
      try {
        entry.read((piece) => written.write(piece));
      } finally {
        measured = written.end();
      }
      if (measured.size !== file.size || measured.sha256 !== file.sha256) {
        throw new Error(
          `${entry.name} was read differently the second time. The disk the backup is on is failing. The restore stopped, and ${target} is not usable`,
        );
      }
      done++;
      options.onProgress?.(done, wanted.size);
    });
    if (done !== wanted.size) throw new Error("the backup changed while it was restored");
    for (const area of [VAULT_AREA, BLOB_AREA]) {
      mkdirSync(path.join(target, area), { recursive: true });
    }
    const notes = writePlainFiles(target);
    flushFolders(target);
    rmSync(mark);
    flushFolder(target);
    return {
      to: target,
      list,
      files: done,
      bytes: checked.bytes,
      replacedInto,
      notes: notes.written,
      notWritten: notes.notWritten,
      older,
    };
  } finally {
    lock.release();
  }
}

function flushFolder(folder: string): void {
  // A directory cannot be opened on Windows, and there a file's own flush is all there is.
  if (process.platform === "win32") return;
  const handle = openSync(folder, "r");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

/** Makes the names of everything that was written stay, as each file's bytes already do. */
function flushFolders(folder: string): void {
  if (process.platform === "win32") return;
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) flushFolders(path.join(folder, entry.name));
  }
  flushFolder(folder);
}

/**
 * Writes the current notes as plain files, each as the journal says it was last written there. So
 * a change that was still waiting to reach the plain files finds them as it left them, and finishes
 * at the next start.
 */
function writePlainFiles(target: string): { written: number; notWritten: NoteNotWritten[] } {
  const journal = new Connection(path.join(target, JOURNAL_AREA, JOURNAL_FILE), { readOnly: true });
  const notWritten: NoteNotWritten[] = [];
  let written = 0;
  try {
    const rows = journal
      .prepare(
        `SELECT f.vault AS vault, r.path AS path, r.hash AS hash FROM files f
         JOIN revisions r ON r.vault = f.vault AND r.revision = f.last_applied
         WHERE r.state = 'live' ORDER BY f.vault, r.path`,
      )
      .iterate() as Iterable<{ vault: string; path: string; hash: string }>;
    for (const { vault, path: at, hash } of rows) {
      const from = path.join(target, ...blobName(vault as VaultId, hash as ContentHash).split("/"));
      if (diskProblem(at as VaultPath) !== null) {
        notWritten.push({ vault, path: at, why: "name" });
        continue;
      }
      if (!existsSync(from)) {
        notWritten.push({ vault, path: at, why: "content" });
        continue;
      }
      const name = plainName(vault as VaultId, at as VaultPath);
      let file: NewFile;
      try {
        file = new NewFile(path.join(target, ...name.split("/")));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Two names this disk takes for one, or a file where a folder must be.
        if (code !== "EEXIST" && code !== "ENOTDIR" && code !== "EISDIR") throw error;
        notWritten.push({ vault, path: at, why: "name" });
        continue;
      }
      try {
        readMeasured(from, (piece) => file.write(piece));
      } finally {
        file.end();
      }
      written++;
    }
  } finally {
    journal.close();
  }
  return { written, notWritten };
}

/** One line of what a backup holds, for a person. */
export function backupWords(list: BackupList, bytes: number): string {
  const files = list.vaults.reduce((sum, vault) => sum + vault.files, 0);
  const versions = list.vaults.reduce((sum, vault) => sum + vault.versions, 0);
  const vaults = list.vaults.length === 1 ? "1 vault" : `${list.vaults.length} vaults`;
  return `${vaults}, ${files} notes and other files, ${versions} versions in the history, ${sizeWords(bytes)}, made ${list.createdAt}`;
}
