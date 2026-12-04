import type { DatabaseSync, StatementSync } from "node:sqlite";
import * as sqlite from "node:sqlite";
import { JournalUnusableError, StoreIoError } from "./errors.js";

export type Param = null | number | bigint | string | Uint8Array;
/** A row. Every integer is a `bigint`, so no sequence passes through a double (rule 4). */
export type Row = Readonly<Record<string, unknown>>;

/** The settings of one open connection, read back from SQLite. */
export interface ConnectionSettings {
  readonly journalMode: string;
  readonly synchronous: string;
}

// Node 26 names the class `Database` and keeps `DatabaseSync` as a deprecated alias.
const named = sqlite as unknown as { readonly Database?: typeof DatabaseSync };
export const Connection: typeof DatabaseSync = named.Database ?? sqlite.DatabaseSync;

/** Versions before this have a WAL bug that can corrupt a database (3.7.0 to 3.51.2). */
const OLDEST_VERSION = [3, 51, 3] as const;
/**
 * A commit writes every page it touches whole, and most touch some thirty indexes and tables by one
 * short row each. So a small page is what keeps a commit small. A database made with another page size
 * keeps it.
 */
export const SMALL_PAGE = 1024;
/**
 * How much of the write-ahead log is kept before its pages are put into the database, in bytes. The log
 * is flushed at every commit, so this decides no durability. A page written by many commits is put into
 * the database once.
 */
const CHECKPOINT_BYTES = 8 << 20;
const SYNCHRONOUS_NAMES = ["off", "normal", "full", "extra"];
const RESULT_NAMES = new Map([
  [5, "SQLITE_BUSY"],
  [8, "SQLITE_READONLY"],
  [10, "SQLITE_IOERR"],
  [11, "SQLITE_CORRUPT"],
  [13, "SQLITE_FULL"],
  [14, "SQLITE_CANTOPEN"],
  [26, "SQLITE_NOTADB"],
]);

/** SQLite's primary result code, or null when the error is not SQLite's. */
export function sqliteResult(error: unknown): number | null {
  if (!(error instanceof Error) || !("errcode" in error)) return null;
  return typeof error.errcode === "number" ? error.errcode & 0xff : null;
}

/** A disk failure inside SQLite as a `StoreIoError`. Any other error as it is. */
function storageError(error: unknown): unknown {
  const result = sqliteResult(error);
  const code = result === null ? undefined : RESULT_NAMES.get(result);
  return code === undefined || !(error instanceof Error)
    ? error
    : new StoreIoError(code, error.message, error);
}

function guarded<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw storageError(error);
  }
}

class Reader {
  readonly #connection: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  constructor(connection: DatabaseSync) {
    this.#connection = connection;
  }

  #prepared(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (statement === undefined) {
      statement = this.#connection.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  get(sql: string, ...params: readonly Param[]): Row | undefined {
    return guarded(() => this.#prepared(sql).get(...params)) as Row | undefined;
  }

  all(sql: string, ...params: readonly Param[]): readonly Row[] {
    return guarded(() => this.#prepared(sql).all(...params)) as readonly Row[];
  }

  protected execute(sql: string, params: readonly Param[]): number {
    return guarded(() => Number(this.#prepared(sql).run(...params).changes));
  }
}

/** Reads of one connection. */
export type Read = Pick<Reader, "get" | "all">;

/** What a transaction sees and may change. */
export class Write extends Reader {
  /** Returns how many rows changed. */
  run(sql: string, ...params: readonly Param[]): number {
    return this.execute(sql, params);
  }
}

/**
 * How a commit reaches the disk. `flushed`: the write-ahead log is flushed before the commit returns
 * (synchronous=FULL), as every commit was before commits could be grouped. `grouped`: the commit is
 * written to the log and left to `JournalDatabase.flush`, which flushes the log once for every
 * commit made this way. Until then a kill of the process loses none of them, because the system
 * holds what was written; a power cut may lose the last of them, and never one without every commit
 * after it: SQLite reads the log back up to its last whole commit, so what remains is the commits
 * up to some moment, in order, and nothing of the rest.
 */
export type Durability = "flushed" | "grouped";

/** A transaction whose statements ran and which is not committed. */
export interface OpenTransaction<T> {
  readonly result: T;
  commit(): void;
}

/**
 * The journal's database: one connection that writes and one that reads. They are apart so that a
 * read sees committed records alone, even while a transaction is open (rule 3).
 */
export class JournalDatabase {
  readonly #writer: DatabaseSync;
  readonly #readerConnection: DatabaseSync;
  readonly #write: Write;
  /** Reads what is committed and flushed. */
  readonly read: Read;
  readonly #point: () => void;
  /** True while a grouped commit waits for `flush`. */
  #unflushed = false;

  private constructor(writer: DatabaseSync, reader: DatabaseSync, point: () => void) {
    this.#writer = writer;
    this.#readerConnection = reader;
    this.#write = new Write(writer);
    this.read = new Reader(reader);
    this.#point = point;
  }

  /**
   * Opens the database. `prepare` runs in one transaction, on a new file before any read. A new file
   * gets pages of `pageSize` bytes, or SQLite's own choice.
   */
  static open(
    file: string,
    prepare: (write: Write) => void,
    point: () => void = () => {},
    pageSize: number | null = null,
  ): JournalDatabase {
    let writer: DatabaseSync | null = null;
    let reader: DatabaseSync | null = null;
    try {
      writer = new Connection(file, { readBigInts: true, timeout: 5000 });
      checkVersion(writer);
      settle(writer, pageSize);
      const settings = settingsOf(writer);
      if (settings.journalMode !== "wal" || settings.synchronous !== "full") {
        throw new JournalUnusableError(
          `SQLite runs with journal_mode=${settings.journalMode} and synchronous=${settings.synchronous}, which would lose a committed edit`,
        );
      }
      const opened = writer;
      inTransaction(opened, () => prepare(new Write(opened)));
      reader = new Connection(file, { readBigInts: true, timeout: 5000, readOnly: true });
      reader.exec("PRAGMA synchronous = FULL");
      return new JournalDatabase(writer, reader, point);
    } catch (error) {
      if (reader?.isOpen) reader.close();
      if (writer?.isOpen) writer.close();
      const result = sqliteResult(error);
      // Not a database, or a damaged one. A damaged journal is never used as it is.
      if (result === 11 || result === 26) {
        throw new JournalUnusableError("the journal's database is damaged", error);
      }
      throw storageError(error);
    }
  }

  settings(): readonly ConnectionSettings[] {
    return [settingsOf(this.#writer), settingsOf(this.#readerConnection)];
  }

  /**
   * Runs `change` in one transaction and returns once it is flushed, or, when `grouped`, once it is
   * written and waits for `flush`. A throw commits nothing.
   */
  transaction<T>(change: (write: Write) => T, durability: Durability = "flushed"): T {
    const open = this.begin(change, durability);
    open.commit();
    return open.result;
  }

  /** Runs `change` in a transaction and leaves it open. A throw commits nothing. */
  begin<T>(change: (write: Write) => T, durability: Durability = "flushed"): OpenTransaction<T> {
    this.#point();
    const grouped = durability === "grouped";
    // SQLite takes the setting only outside a transaction. It goes back as the transaction ends.
    if (grouped) guarded(() => this.#writer.exec("PRAGMA synchronous = NORMAL"));
    try {
      guarded(() => this.#writer.exec("BEGIN IMMEDIATE"));
    } catch (error) {
      if (grouped) this.#flushEveryCommit();
      throw error;
    }
    return this.#orRollback(grouped, () => {
      const result = change(this.#write);
      return {
        result,
        commit: () => {
          this.#orRollback(grouped, () => {
            this.#point();
            guarded(() => this.#writer.exec("COMMIT"));
          });
          if (grouped) {
            this.#unflushed = true;
            this.#flushEveryCommit();
          }
          this.#point();
        },
      };
    });
  }

  /** True while a grouped commit is written and not yet flushed. */
  get unflushed(): boolean {
    return this.#unflushed;
  }

  /**
   * Flushes every grouped commit: one small flushed commit, whose flush of the write-ahead log
   * covers all that was written to it before. Does nothing when no grouped commit waits. Only the
   * journal's database has grouped commits, and with them the record this touches.
   */
  flush(): void {
    if (!this.#unflushed) return;
    this.#point();
    guarded(() => {
      this.#writer.exec("BEGIN IMMEDIATE");
      try {
        // A commit that touches no page is not written, and so flushes nothing; and SQLite does
        // not touch a page to write what is already there. So one blank goes on and comes off again:
        // the record ends as it was, byte for byte, and its page is written with the commit.
        this.#writer.exec("UPDATE server_meta SET record = record || ' ' WHERE id = 1");
        this.#writer.exec(
          "UPDATE server_meta SET record = substr(record, 1, length(record) - 1) WHERE id = 1",
        );
        this.#writer.exec("COMMIT");
      } catch (error) {
        rollBack(this.#writer);
        throw error;
      }
    });
    this.#unflushed = false;
    this.#point();
  }

  #flushEveryCommit(): void {
    guarded(() => this.#writer.exec("PRAGMA synchronous = FULL"));
  }

  #orRollback<T>(grouped: boolean, run: () => T): T {
    try {
      return run();
    } catch (error) {
      rollBack(this.#writer);
      if (grouped) this.#flushEveryCommit();
      throw error;
    }
  }

  close(): void {
    if (this.#readerConnection.isOpen) this.#readerConnection.close();
    if (this.#writer.isOpen) this.#writer.close();
  }
}

function inTransaction(connection: DatabaseSync, run: () => void): void {
  connection.exec("BEGIN IMMEDIATE");
  try {
    run();
    connection.exec("COMMIT");
  } catch (error) {
    rollBack(connection);
    throw error;
  }
}

/** SQLite may have rolled back on its own, as it does when the disk is full. */
function rollBack(connection: DatabaseSync): void {
  if (connection.isTransaction) connection.exec("ROLLBACK");
}

function settle(connection: DatabaseSync, pageSize: number | null): void {
  // Before the mode, which makes the file. It changes nothing of one that is there.
  if (pageSize !== null) connection.exec(`PRAGMA page_size = ${pageSize}`);
  connection.exec("PRAGMA journal_mode = WAL");
  connection.exec("PRAGMA synchronous = FULL");
  connection.exec("PRAGMA trusted_schema = OFF");
  const page = connection.prepare("PRAGMA page_size").get() as Row;
  const pages = Math.ceil(CHECKPOINT_BYTES / Number(page.page_size));
  connection.exec(`PRAGMA wal_autocheckpoint = ${pages}`);
}

function settingsOf(connection: DatabaseSync): ConnectionSettings {
  const mode = connection.prepare("PRAGMA journal_mode").get() as Row;
  const synchronous = connection.prepare("PRAGMA synchronous").get() as Row;
  return {
    journalMode: String(mode.journal_mode),
    synchronous: SYNCHRONOUS_NAMES[Number(synchronous.synchronous)] ?? "unknown",
  };
}

function checkVersion(connection: DatabaseSync): void {
  const row = connection.prepare("SELECT sqlite_version() AS version").get() as Row;
  const parts = String(row.version).split(".").map(Number);
  for (const [index, oldest] of OLDEST_VERSION.entries()) {
    const part = parts[index] ?? 0;
    if (part > oldest) return;
    if (part < oldest) {
      throw new JournalUnusableError(`SQLite ${row.version} is older than 3.51.3`);
    }
  }
}

/**
 * Holds the data directory for one process. The lock is SQLite's own lock on a file that holds
 * nothing, so the system drops it when the process ends in any way, on every platform.
 */
export class DirectoryLock {
  readonly #connection: DatabaseSync;

  private constructor(connection: DatabaseSync) {
    this.#connection = connection;
  }

  /** Returns null when another process, or another store in this one, holds the lock. */
  static take(file: string): DirectoryLock | null {
    const connection = new Connection(file, { timeout: 0 });
    try {
      connection.exec("BEGIN EXCLUSIVE");
      return new DirectoryLock(connection);
    } catch (error) {
      connection.close();
      if (sqliteResult(error) === 5) return null;
      throw storageError(error);
    }
  }

  release(): void {
    if (this.#connection.isOpen) this.#connection.close();
  }
}
