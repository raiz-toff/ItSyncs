/**
 * What the admin web page must remember: the one account, its sessions, names the owner gave, and
 * settings. They are in a database of their own beside the journal's, so that nothing here can touch
 * the journal. Nothing here is needed for sync.
 */
import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { JournalDatabase, type Row, type Write } from "./database.js";
import { JournalUnusableError } from "./errors.js";
import { JOURNAL_AREA } from "./names.js";

const ADMIN_FILE = "admin.sqlite";
const ADMIN_VERSION = 4;
const REPLACED = "replaced-by ";
const VAULT_NAME = "vault-name ";
const CREATED_VAULTS = "created-vaults";
const RETIRED_DEFAULT_VAULT = "retired-default-vault";
const PUBLIC_URL = "public-url";
const CODES_SAVED = "recovery-codes-saved";

/** Only the SHA-256 of a recovery code is kept. `used_at` is null until the code is used. */
const RECOVERY_CODES = `CREATE TABLE recovery_codes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     hash BLOB NOT NULL UNIQUE,
     created_at INTEGER NOT NULL,
     used_at INTEGER
   )`;

/**
 * The authenticator app, when the owner turned it on: the one row is the secret both sides make their
 * 6-digit codes from. `last_step` is the newest 30-second step a code was accepted for, so that no
 * code works twice and none from before it works at all.
 */
const AUTHENTICATOR = `CREATE TABLE authenticator (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     secret BLOB NOT NULL,
     created_at INTEGER NOT NULL,
     last_step INTEGER NOT NULL
   )`;
/** Steps to come whose code was typed too early and told to be of another time: it never opens. */
const REFUSED_STEPS = "CREATE TABLE authenticator_refused (step INTEGER PRIMARY KEY)";

/**
 * The passkeys the owner added. `credential` is the name the passkey gives itself, and `public_key`
 * what its signatures are checked with: neither is a secret. `counter` is the newest count a
 * signature carried, so that an older one is known. `rp_id` is the address the passkey belongs to: a
 * browser offers it at no other.
 */
const PASSKEYS = `CREATE TABLE passkeys (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     credential BLOB NOT NULL UNIQUE,
     public_key BLOB NOT NULL,
     counter INTEGER NOT NULL,
     transports TEXT NOT NULL,
     backup_eligible INTEGER NOT NULL,
     backed_up INTEGER NOT NULL,
     rp_id TEXT NOT NULL,
     aaguid TEXT NOT NULL,
     name TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     last_used_at INTEGER
   )`;

const TABLES = [
  `CREATE TABLE account (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     password TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     changed_at INTEGER NOT NULL
   )`,
  `CREATE TABLE sessions (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     hash BLOB NOT NULL UNIQUE,
     previous BLOB UNIQUE,
     previous_until INTEGER,
     csrf TEXT NOT NULL,
     epoch TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     seen_at INTEGER NOT NULL,
     rotated_at INTEGER NOT NULL,
     proved_at INTEGER NOT NULL DEFAULT 0
   )`,
  "CREATE TABLE settings (name TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)",
  // The time too: after a restore of the journal alone, another alert may get the same number.
  "CREATE TABLE dismissed (alert INTEGER PRIMARY KEY, at INTEGER NOT NULL)",
  "CREATE TABLE device_names (device TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL)",
  RECOVERY_CODES,
  AUTHENTICATOR,
  REFUSED_STEPS,
  PASSKEYS,
];

/** From version 1: recovery codes, and when a session last proved itself. Nothing is lost. */
const FROM_1 = [
  "ALTER TABLE sessions ADD COLUMN proved_at INTEGER NOT NULL DEFAULT 0",
  RECOVERY_CODES,
];

/** From version 2: the authenticator app. It is off until the owner turns it on. Nothing is lost. */
const FROM_2 = [AUTHENTICATOR, REFUSED_STEPS];

/** From version 3: passkeys. There is none until the owner adds one. Nothing is lost. */
const FROM_3 = [PASSKEYS];

/** What each version needs to become the next one. A file goes through all that are left to it. */
const UPGRADES: Readonly<Record<number, readonly string[]>> = {
  1: FROM_1,
  2: FROM_2,
  3: FROM_3,
};

function prepare(write: Write): void {
  const version = Number(write.get("PRAGMA user_version")?.user_version ?? 0n);
  if (version === ADMIN_VERSION) return;
  if (version > ADMIN_VERSION) {
    throw new JournalUnusableError(
      `the admin data was written by a newer version (${version}, this server knows ${ADMIN_VERSION})`,
    );
  }
  // All of it in the one transaction this runs in: a file is of the old version or of the new one.
  if (version === 0) for (const statement of TABLES) write.run(statement);
  else {
    for (let from = version; from < ADMIN_VERSION; from++) {
      const steps = UPGRADES[from];
      if (steps === undefined) {
        throw new JournalUnusableError(`the admin data is of version ${from}, which is not known`);
      }
      for (const statement of steps) write.run(statement);
    }
  }
  write.run(`PRAGMA user_version = ${ADMIN_VERSION}`);
}

export interface SessionRecord {
  readonly id: number;
  /** The SHA-256 of the session's secret. The secret itself is kept nowhere. */
  readonly hash: Uint8Array;
  /** The hash before the last change of the secret. */
  readonly previous: Uint8Array | null;
  /** Until when the one before still works. Null until the new one was used. */
  readonly previousUntilMs: number | null;
  /** Known only to the page that holds the session. Useless without the session's secret. */
  readonly csrf: string;
  readonly epoch: string;
  readonly createdAtMs: number;
  readonly seenAtMs: number;
  readonly rotatedAtMs: number;
  /** When the password was last given for it. 0: never, a session from before that was kept. */
  readonly provedAtMs: number;
}

/** A recovery code that was not used yet. */
export interface RecoveryCodeRecord {
  readonly id: number;
  readonly hash: Uint8Array;
}

/** The authenticator app that is turned on. */
export interface AuthenticatorRecord {
  /** What the codes are made from. Whoever reads it can make them. */
  readonly secret: Uint8Array;
  readonly createdAtMs: number;
  /** The newest step a code was accepted for. */
  readonly lastStep: number;
}

/** A passkey the owner added. */
export interface PasskeyRecord {
  readonly id: number;
  /** The name the passkey gives itself. A browser sends it with every signature. */
  readonly credential: Uint8Array;
  /** What its signatures are checked with, as the passkey gave it (a COSE key). */
  readonly publicKey: Uint8Array;
  /** The newest count a signature carried. 0 for a passkey that does not count. */
  readonly counter: number;
  /** How a browser reaches it, as the browser said when it was added. */
  readonly transports: readonly string[];
  /** It may be kept in more than one place: a password manager syncs it. */
  readonly backupEligible: boolean;
  /** It is kept in more than one place, by what it said when it was last used. */
  readonly backedUp: boolean;
  /** The address it belongs to. */
  readonly rpId: string;
  /** The kind of thing that keeps it, as it said itself. All zeros when it did not say. */
  readonly aaguid: string;
  readonly name: string;
  readonly createdAtMs: number;
  readonly lastUsedAtMs: number | null;
}

export type NewPasskey = Omit<PasskeyRecord, "id" | "createdAtMs" | "lastUsedAtMs">;

/** A signature of a passkey that was checked: what it says about the passkey now. */
export interface PasskeyUse {
  readonly id: number;
  readonly counter: number;
  readonly backedUp: boolean;
}

/**
 * A new password without the one before: by a recovery code, by the code of the server, or by a
 * passkey.
 */
export interface AccountReset {
  /** The recovery code that allows it and is used up. Null: another proof did, and none is used. */
  readonly code: number | null;
  readonly password: string;
  /** The one session in place of all. */
  readonly session: NewSession;
  /**
   * Every other proof goes: the recovery codes, so a new set must be made, the authenticator app,
   * which is turned off, and every passkey.
   */
  readonly dropCodes: boolean;
}

export type NewSession = Pick<SessionRecord, "hash" | "csrf" | "epoch">;

const bytesOf = (value: unknown): Uint8Array => Uint8Array.from(value as Uint8Array);
const numberOrNull = (value: unknown): number | null => (value === null ? null : Number(value));

function sessionOf(row: Row): SessionRecord {
  return {
    id: Number(row.id),
    hash: bytesOf(row.hash),
    previous: row.previous === null ? null : bytesOf(row.previous),
    previousUntilMs: numberOrNull(row.previous_until),
    csrf: row.csrf as string,
    epoch: row.epoch as string,
    createdAtMs: Number(row.created_at),
    seenAtMs: Number(row.seen_at),
    rotatedAtMs: Number(row.rotated_at),
    provedAtMs: Number(row.proved_at),
  };
}

function passkeyOf(row: Row): PasskeyRecord {
  return {
    id: Number(row.id),
    credential: bytesOf(row.credential),
    publicKey: bytesOf(row.public_key),
    counter: Number(row.counter),
    transports: (row.transports as string).split(",").filter((part) => part !== ""),
    backupEligible: Number(row.backup_eligible) === 1,
    backedUp: Number(row.backed_up) === 1,
    rpId: row.rp_id as string,
    aaguid: row.aaguid as string,
    name: row.name as string,
    createdAtMs: Number(row.created_at),
    lastUsedAtMs: numberOrNull(row.last_used_at),
  };
}

/**
 * Writes down that a passkey signed. The count must be later than the one before, or both must be 0
 * (a passkey that does not count). False, and nothing changed, otherwise, or when the passkey is gone.
 */
function usePasskey(write: Write, use: PasskeyUse, atMs: number): boolean {
  const used = write.run(
    `UPDATE passkeys SET counter = ?, backed_up = ?, last_used_at = ?
     WHERE id = ? AND (counter < ? OR (counter = 0 AND ? = 0))`,
    use.counter,
    use.backedUp ? 1 : 0,
    atMs,
    use.id,
    use.counter,
    use.counter,
  );
  return used === 1;
}

function addSession(write: Write, session: NewSession, atMs: number, most: number): void {
  write.run(
    `INSERT INTO sessions (hash, csrf, epoch, created_at, seen_at, rotated_at, proved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    session.hash,
    session.csrf,
    session.epoch,
    atMs,
    atMs,
    atMs,
    atMs,
  );
  write.run(
    `DELETE FROM sessions WHERE id NOT IN
       (SELECT id FROM sessions ORDER BY seen_at DESC, id DESC LIMIT ?)`,
    most,
  );
}

export class AdminRecords {
  readonly #database: JournalDatabase;

  private constructor(database: JournalDatabase) {
    this.#database = database;
  }

  /** Whether there is anything of an admin. A file with nothing in it is none. */
  static exists(directory: string): boolean {
    const file = path.join(directory, JOURNAL_AREA, ADMIN_FILE);
    return existsSync(file) && statSync(file).size > 0;
  }

  /** Opened after the store, whose lock covers the whole data directory. */
  static open(directory: string): AdminRecords {
    const area = path.join(directory, JOURNAL_AREA);
    mkdirSync(area, { recursive: true });
    const file = path.join(area, ADMIN_FILE);
    const isNew = !AdminRecords.exists(directory);
    // What a deleted file left beside it would be taken for changes of the new one.
    if (isNew) for (const end of ["-wal", "-shm"]) rmSync(`${file}${end}`, { force: true });
    let database: JournalDatabase;
    try {
      database = JournalDatabase.open(file, prepare);
    } catch (error) {
      if (!(error instanceof JournalUnusableError)) throw error;
      throw new JournalUnusableError(
        `the admin data in ${file} cannot be used: ${error.message}`,
        error,
      );
    }
    // Windows ignores the mode.
    if (isNew) chmodSync(file, 0o600);
    return new AdminRecords(database);
  }

  close(): void {
    this.#database.close();
  }

  #run(sql: string, ...params: readonly (string | number | null | Uint8Array)[]): number {
    return this.#database.transaction((write) => write.run(sql, ...params));
  }

  // The account.

  /** The password's hash and how it was made, or null while there is no admin. */
  password(): string | null {
    const row = this.#database.read.get("SELECT password FROM account WHERE id = 1");
    return row === undefined ? null : (row.password as string);
  }

  /** Makes the admin with its first session. False when there is one already. */
  createAccount(password: string, session: NewSession, atMs: number, most: number): boolean {
    return this.#database.transaction((write) => {
      const added = write.run(
        "INSERT OR IGNORE INTO account (id, password, created_at, changed_at) VALUES (1, ?, ?, ?)",
        password,
        atMs,
        atMs,
      );
      if (added === 0) return false;
      write.run("DELETE FROM sessions");
      addSession(write, session, atMs, most);
      return true;
    });
  }

  /** Changes the password, when it is still the one given, and ends every session but a new one. */
  changePassword(
    from: string,
    to: string,
    session: NewSession,
    atMs: number,
    most: number,
  ): boolean {
    return this.#database.transaction((write) => {
      const changed = write.run(
        "UPDATE account SET password = ?, changed_at = ? WHERE id = 1 AND password = ?",
        to,
        atMs,
        from,
      );
      if (changed === 0) return false;
      write.run("DELETE FROM sessions");
      addSession(write, session, atMs, most);
      return true;
    });
  }

  /**
   * Sets a new password without the one before, ends every session and begins one. False, and nothing
   * changed, when there is no admin or the recovery code was used meanwhile.
   */
  resetAccount(reset: AccountReset, atMs: number, most: number): boolean {
    return this.#database.transaction((write) => {
      if (write.get("SELECT 1 AS found FROM account WHERE id = 1") === undefined) return false;
      if (reset.code !== null) {
        const used = write.run(
          "UPDATE recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL",
          atMs,
          reset.code,
        );
        if (used === 0) return false;
      }
      write.run(
        "UPDATE account SET password = ?, changed_at = ? WHERE id = 1",
        reset.password,
        atMs,
      );
      if (reset.dropCodes) {
        write.run("DELETE FROM recovery_codes");
        write.run("DELETE FROM settings WHERE name = ?", CODES_SAVED);
        write.run("DELETE FROM authenticator");
        write.run("DELETE FROM authenticator_refused");
        write.run("DELETE FROM passkeys");
      }
      write.run("DELETE FROM sessions");
      addSession(write, reset.session, atMs, most);
      return true;
    });
  }

  // Recovery codes.

  /** The codes that still work. */
  recoveryCodes(): readonly RecoveryCodeRecord[] {
    return this.#database.read
      .all("SELECT id, hash FROM recovery_codes WHERE used_at IS NULL ORDER BY id")
      .map((row) => ({ id: Number(row.id), hash: bytesOf(row.hash) }));
  }

  recoveryCodesLeft(): number {
    const row = this.#database.read.get(
      "SELECT count(*) AS left FROM recovery_codes WHERE used_at IS NULL",
    );
    return Number(row?.left ?? 0);
  }

  /** Whether the owner typed one of the codes that are there now back, so has them. */
  recoveryCodesSaved(): boolean {
    return this.setting(CODES_SAVED) !== null;
  }

  /** A new set in place of every code there was. It is not saved until the owner says so. */
  replaceRecoveryCodes(hashes: readonly Uint8Array[], atMs: number): void {
    this.#database.transaction((write) => {
      write.run("DELETE FROM recovery_codes");
      write.run("DELETE FROM settings WHERE name = ?", CODES_SAVED);
      for (const hash of hashes) {
        write.run("INSERT INTO recovery_codes (hash, created_at) VALUES (?, ?)", hash, atMs);
      }
    });
  }

  markRecoveryCodesSaved(atMs: number): void {
    this.setSetting(CODES_SAVED, `${atMs}`);
  }

  /** Uses one code up and changes nothing else. False when it was used already. */
  useRecoveryCode(id: number, atMs: number): boolean {
    const used = this.#run(
      "UPDATE recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL",
      atMs,
      id,
    );
    return used === 1;
  }

  // The authenticator app.

  /** The authenticator that is on, or null while it is off. */
  authenticator(): AuthenticatorRecord | null {
    const row = this.#database.read.get(
      "SELECT secret, created_at, last_step FROM authenticator WHERE id = 1",
    );
    if (row === undefined) return null;
    return {
      secret: bytesOf(row.secret),
      createdAtMs: Number(row.created_at),
      lastStep: Number(row.last_step),
    };
  }

  /**
   * Turns the authenticator on with this secret, in place of the one before if there was one. `step`
   * is the step of the code that showed the owner's app has the secret, so that code is used up.
   */
  setAuthenticator(secret: Uint8Array, step: number, atMs: number): void {
    this.#database.transaction((write) => {
      write.run("DELETE FROM authenticator_refused");
      write.run(
        `INSERT INTO authenticator (id, secret, created_at, last_step) VALUES (1, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET secret = excluded.secret,
           created_at = excluded.created_at, last_step = excluded.last_step`,
        secret,
        atMs,
        step,
      );
    });
  }

  /**
   * Uses the code of this step up. False, and nothing changed, when a code of this step or of a later
   * one was accepted before, when the step was refused, or when the authenticator is off.
   */
  useAuthenticatorStep(step: number): boolean {
    return this.#database.transaction((write) => {
      const used = write.run(
        `UPDATE authenticator SET last_step = ? WHERE id = 1 AND last_step < ?
           AND NOT EXISTS (SELECT 1 FROM authenticator_refused WHERE step = ?)`,
        step,
        step,
        step,
      );
      if (used === 1) write.run("DELETE FROM authenticator_refused WHERE step <= ?", step);
      return used === 1;
    });
  }

  /** The code of this step, which is still to come, will not open anything. */
  refuseAuthenticatorStep(step: number): void {
    this.#run("INSERT OR IGNORE INTO authenticator_refused (step) VALUES (?)", step);
  }

  /** Turns the authenticator off. False when it was off. */
  removeAuthenticator(): boolean {
    return this.#database.transaction((write) => {
      write.run("DELETE FROM authenticator_refused");
      return write.run("DELETE FROM authenticator") === 1;
    });
  }

  // Passkeys.

  /** Every passkey, the oldest first. */
  passkeys(): readonly PasskeyRecord[] {
    return this.#database.read.all("SELECT * FROM passkeys ORDER BY id").map(passkeyOf);
  }

  passkeyCount(): number {
    const row = this.#database.read.get("SELECT count(*) AS found FROM passkeys");
    return Number(row?.found ?? 0);
  }

  /** The passkey that gives itself this name, or null. */
  passkeyByCredential(credential: Uint8Array): PasskeyRecord | null {
    const row = this.#database.read.get("SELECT * FROM passkeys WHERE credential = ?", credential);
    return row === undefined ? null : passkeyOf(row);
  }

  /**
   * Adds a passkey and answers its number. Null, and nothing changed, when it is there already or
   * when there are `most` of them.
   */
  addPasskey(passkey: NewPasskey, atMs: number, most: number): number | null {
    return this.#database.transaction((write) => {
      const row = write.get("SELECT count(*) AS found FROM passkeys");
      if (Number(row?.found ?? 0) >= most) return null;
      const added = write.run(
        `INSERT OR IGNORE INTO passkeys (credential, public_key, counter, transports,
           backup_eligible, backed_up, rp_id, aaguid, name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        passkey.credential,
        passkey.publicKey,
        passkey.counter,
        passkey.transports.join(","),
        passkey.backupEligible ? 1 : 0,
        passkey.backedUp ? 1 : 0,
        passkey.rpId,
        passkey.aaguid,
        passkey.name,
        atMs,
      );
      if (added === 0) return null;
      const made = write.get("SELECT id FROM passkeys WHERE credential = ?", passkey.credential);
      return made === undefined ? null : Number(made.id);
    });
  }

  /** False when there is no such passkey. */
  renamePasskey(id: number, name: string): boolean {
    return this.#run("UPDATE passkeys SET name = ? WHERE id = ?", name, id) === 1;
  }

  /** False when there is no such passkey. */
  removePasskey(id: number): boolean {
    return this.#run("DELETE FROM passkeys WHERE id = ?", id) === 1;
  }

  /**
   * A passkey signed for a session that is there already. False, and nothing changed, when its count
   * is not later than the one before, or when the passkey was removed meanwhile.
   */
  usePasskey(use: PasskeyUse, atMs: number): boolean {
    return this.#database.transaction((write) => usePasskey(write, use, atMs));
  }

  /**
   * Adds a session for a passkey whose signature was checked, and ends `replaces`. The passkey's
   * count is written with the same stroke: when it is not later than the one before, or the passkey
   * was removed meanwhile, there is no session.
   */
  addSessionByPasskey(
    use: PasskeyUse,
    session: NewSession,
    replaces: number | null,
    atMs: number,
    most: number,
  ): boolean {
    return this.#database.transaction((write) => {
      if (write.get("SELECT 1 AS found FROM account WHERE id = 1") === undefined) return false;
      if (!usePasskey(write, use, atMs)) return false;
      if (replaces !== null) write.run("DELETE FROM sessions WHERE id = ?", replaces);
      addSession(write, session, atMs, most);
      return true;
    });
  }

  // Sessions.

  /** The password was given again for this session. */
  proveSession(id: number, atMs: number): void {
    this.#run("UPDATE sessions SET proved_at = ? WHERE id = ?", atMs, id);
  }

  /**
   * Adds a session while the password is still the one that was checked, and ends `replaces`. With
   * `code`, a recovery code stood in for the authenticator app: it is used up with the same stroke,
   * and when it was used meanwhile there is no session.
   */
  addSession(
    password: string,
    session: NewSession,
    replaces: number | null,
    atMs: number,
    most: number,
    code: number | null = null,
  ): boolean {
    return this.#database.transaction((write) => {
      const row = write.get("SELECT password FROM account WHERE id = 1");
      if (row?.password !== password) return false;
      if (code !== null) {
        const used = write.run(
          "UPDATE recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL",
          atMs,
          code,
        );
        if (used === 0) return false;
      }
      if (replaces !== null) write.run("DELETE FROM sessions WHERE id = ?", replaces);
      addSession(write, session, atMs, most);
      return true;
    });
  }

  /** The session with this hash, now or before its last change of secret. */
  sessionByHash(hash: Uint8Array): SessionRecord | null {
    const row = this.#database.read.get(
      "SELECT * FROM sessions WHERE hash = ? OR previous = ?",
      hash,
      hash,
    );
    return row === undefined ? null : sessionOf(row);
  }

  seen(id: number, atMs: number): void {
    this.#run("UPDATE sessions SET seen_at = ? WHERE id = ?", atMs, id);
  }

  rotate(id: number, hash: Uint8Array, previous: Uint8Array, atMs: number): void {
    this.#run(
      `UPDATE sessions SET hash = ?, previous = ?, previous_until = NULL, rotated_at = ?, seen_at = ?
       WHERE id = ?`,
      hash,
      previous,
      atMs,
      atMs,
      id,
    );
  }

  endPrevious(id: number, untilMs: number): void {
    this.#run("UPDATE sessions SET previous_until = ? WHERE id = ?", untilMs, id);
  }

  endSession(id: number): void {
    this.#run("DELETE FROM sessions WHERE id = ?", id);
  }

  endAllSessions(): number {
    return this.#run("DELETE FROM sessions");
  }

  endSessionsBefore(createdMs: number, seenMs: number): void {
    const due = this.#database.read.get(
      "SELECT 1 AS found FROM sessions WHERE created_at <= ? OR seen_at <= ? LIMIT 1",
      createdMs,
      seenMs,
    );
    if (due === undefined) return;
    this.#run("DELETE FROM sessions WHERE created_at <= ? OR seen_at <= ?", createdMs, seenMs);
  }

  // Settings and names.

  setting(name: string): string | null {
    const row = this.#database.read.get("SELECT value FROM settings WHERE name = ?", name);
    return row === undefined ? null : (row.value as string);
  }

  setSetting(name: string, value: string | null): void {
    if (value === null) this.#run("DELETE FROM settings WHERE name = ?", name);
    else {
      this.#run(
        `INSERT INTO settings (name, value) VALUES (?, ?)
         ON CONFLICT (name) DO UPDATE SET value = excluded.value`,
        name,
        value,
      );
    }
  }

  deviceNames(): ReadonlyMap<string, string> {
    return new Map(
      this.#database.read
        .all("SELECT device, name FROM device_names")
        .map((row) => [row.device as string, row.name as string]),
    );
  }

  nameDevice(device: string, name: string): void {
    this.#run(
      `INSERT INTO device_names (device, name) VALUES (?, ?)
       ON CONFLICT (device) DO UPDATE SET name = excluded.name`,
      device,
      name,
    );
  }

  /**
   * Devices that were connected again: the older entry, and the device that took its place. They are
   * kept as settings, so the admin data keeps its version.
   */
  replacedDevices(): ReadonlyMap<string, string> {
    return new Map(
      this.#database.read
        .all("SELECT name, value FROM settings WHERE name LIKE 'replaced-by %'")
        .map((row) => [(row.name as string).slice(REPLACED.length), row.value as string]),
    );
  }

  markReplaced(older: string, newer: string): void {
    this.setSetting(`${REPLACED}${older}`, newer);
  }

  publicUrl(): string | null {
    return this.setting(PUBLIC_URL);
  }

  setPublicUrl(url: string | null): void {
    this.setSetting(PUBLIC_URL, url);
  }

  vaultNames(): ReadonlyMap<string, string> {
    return new Map(
      this.#database.read
        .all("SELECT name, value FROM settings WHERE name LIKE 'vault-name %'")
        .map((row) => [(row.name as string).slice(VAULT_NAME.length), row.value as string]),
    );
  }

  nameVault(vault: string, name: string): void {
    this.setSetting(`${VAULT_NAME}${vault}`, name);
  }

  createdVaults(): readonly string[] {
    const raw = this.setting(CREATED_VAULTS);
    if (raw === null || raw === "") return [];
    return raw
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part !== "");
  }

  addCreatedVault(vault: string): void {
    const known = this.createdVaults();
    if (known.includes(vault)) return;
    this.setSetting(CREATED_VAULTS, [...known, vault].join(","));
  }

  retiredDefaultVault(): string | null {
    return this.setting(RETIRED_DEFAULT_VAULT);
  }

  setRetiredDefaultVault(vault: string | null): void {
    this.setSetting(RETIRED_DEFAULT_VAULT, vault);
  }

  // Dismissed alerts.

  dismiss(alert: number, atMs: number, oldestKept: number): void {
    this.#database.transaction((write) => {
      write.run("INSERT OR REPLACE INTO dismissed (alert, at) VALUES (?, ?)", alert, atMs);
      write.run("DELETE FROM dismissed WHERE alert < ?", oldestKept);
    });
  }

  bringBack(alert: number): void {
    this.#run("DELETE FROM dismissed WHERE alert = ?", alert);
  }

  /** The time of each dismissed alert, by its number. */
  dismissed(): ReadonlyMap<number, number> {
    return new Map(
      this.#database.read
        .all("SELECT alert, at FROM dismissed")
        .map((row) => [Number(row.alert), Number(row.at)]),
    );
  }
}
