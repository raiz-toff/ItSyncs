/** The admin's recovery codes and proofs in its own database, and a file of the version before. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, type TestContext, test } from "node:test";
import { AdminRecords, type NewPasskey, type NewSession } from "#src/admin-records.js";
import { JournalUnusableError } from "#src/errors.js";
import { adminVersionTwoFile } from "./support/admin-v2-file.js";
import { adminVersionThreeFile } from "./support/admin-v3-file.js";

const base = mkdtempSync(path.join(tmpdir(), "itsyncs-admin-"));
let made = 0;
// Once every test has closed what it opened.
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));

const folder = (): string => path.join(base, `${made++}`);

function opened(t: TestContext, directory = folder()): AdminRecords {
  const records = AdminRecords.open(directory);
  t.after(() => records.close());
  return records;
}

const hash = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const session = (n: number): NewSession => ({ hash: hash(n), csrf: `csrf-${n}`, epoch: "e" });
const MOST = 20;
const passkey = (n: number, more: Partial<NewPasskey> = {}): NewPasskey => ({
  credential: new Uint8Array(16).fill(n),
  publicKey: new Uint8Array(77).fill(n),
  counter: 0,
  transports: ["internal", "hybrid"],
  backupEligible: true,
  backedUp: true,
  rpId: "notes.example.com",
  aaguid: "00000000-0000-0000-0000-000000000000",
  name: `Passkey ${n}`,
  ...more,
});

/** The tables as version 1 made them, with an admin, a session and a setting. */
function versionOne(directory: string): void {
  mkdirSync(path.join(directory, "db"), { recursive: true });
  const database = new DatabaseSync(path.join(directory, "db", "admin.sqlite"));
  database.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE account (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      password TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      changed_at INTEGER NOT NULL
    );
    CREATE TABLE sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash BLOB NOT NULL UNIQUE,
      previous BLOB UNIQUE,
      previous_until INTEGER,
      csrf TEXT NOT NULL,
      epoch TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      seen_at INTEGER NOT NULL,
      rotated_at INTEGER NOT NULL
    );
    CREATE TABLE settings (name TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
    CREATE TABLE dismissed (alert INTEGER PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE device_names (device TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL);
    INSERT INTO account VALUES (1, 'kept-hash', 5, 5);
    INSERT INTO settings VALUES ('default-set', 'fog-lamp');
    INSERT INTO device_names VALUES ('d1', 'Phone');
    PRAGMA user_version = 1;
  `);
  database
    .prepare(
      "INSERT INTO sessions (hash, csrf, epoch, created_at, seen_at, rotated_at) VALUES (?, 'c', 'e', 7, 7, 7)",
    )
    .run(hash(9));
  database.close();
}

test("a file of version 1 is upgraded as it is opened, and keeps its admin, session and settings", (t) => {
  const directory = folder();
  versionOne(directory);
  const records = opened(t, directory);
  assert.equal(records.password(), "kept-hash");
  assert.equal(records.setting("default-set"), "fog-lamp");
  assert.deepEqual([...records.deviceNames()], [["d1", "Phone"]]);
  const kept = records.sessionByHash(hash(9));
  assert.equal(kept?.csrf, "c");
  assert.equal(kept?.provedAtMs, 0, "a session from before never proved itself");
  assert.equal(records.recoveryCodesLeft(), 0);
  assert.equal(records.recoveryCodesSaved(), false);
  // And it works on: a code is made and used.
  records.replaceRecoveryCodes([hash(1)], 10);
  assert.equal(records.recoveryCodesLeft(), 1);
  records.close();
  const again = opened(t, directory);
  assert.equal(again.recoveryCodesLeft(), 1, "opened a second time, nothing is made anew");
});

test("a file of a later version is refused, and not changed", (t) => {
  const directory = folder();
  opened(t, directory).close();
  const file = path.join(directory, "db", "admin.sqlite");
  const database = new DatabaseSync(file);
  database.exec("PRAGMA user_version = 5");
  database.close();
  assert.throws(() => AdminRecords.open(directory), JournalUnusableError);
  const untouched = new DatabaseSync(file);
  assert.equal(untouched.prepare("PRAGMA user_version").get()?.user_version, 5);
  untouched.close();
});

const versionOf = (directory: string): unknown => {
  const database = new DatabaseSync(path.join(directory, "db", "admin.sqlite"));
  const version = database.prepare("PRAGMA user_version").get()?.user_version;
  database.close();
  return version;
};

test("a file of version 2, as part 1 wrote it, is upgraded with nothing lost and the authenticator off", (t) => {
  const directory = folder();
  mkdirSync(path.join(directory, "db"), { recursive: true });
  writeFileSync(path.join(directory, "db", "admin.sqlite"), adminVersionTwoFile());
  assert.equal(versionOf(directory), 2, "the file is what it says it is");
  const records = opened(t, directory);
  assert.equal(records.password(), "scrypt$kept-by-part-1");
  for (const n of [1, 2]) {
    const kept = records.sessionByHash(hash(n));
    assert.equal(kept?.csrf, `csrf-${n}`);
    assert.equal(kept?.provedAtMs, n * 1000);
  }
  assert.deepEqual(
    records.recoveryCodes().map((code) => code.hash[0]),
    [12, 13],
    "the used code stays used",
  );
  assert.equal(records.recoveryCodesSaved(), true);
  assert.equal(records.setting("default-set"), "fog-lamp");
  assert.deepEqual([...records.deviceNames()], [["d1", "Phone"]]);
  assert.deepEqual([...records.replacedDevices()], [["d0", "d1"]]);
  assert.deepEqual([...records.dismissed()], [[7, 4500]]);
  assert.equal(records.authenticator(), null, "nobody turned it on");
  // And it works on.
  records.setAuthenticator(hash(5), 100, 5000);
  assert.equal(records.useAuthenticatorStep(101), true);
  records.close();
  assert.equal(versionOf(directory), 4);
  const again = opened(t, directory);
  assert.equal(again.authenticator()?.lastStep, 101, "opened a second time, nothing is made anew");
  assert.equal(again.recoveryCodesLeft(), 2);
});

test("a file of version 3, as part 2 wrote it, is upgraded with nothing lost and no passkey", (t) => {
  const directory = folder();
  mkdirSync(path.join(directory, "db"), { recursive: true });
  writeFileSync(path.join(directory, "db", "admin.sqlite"), adminVersionThreeFile());
  assert.equal(versionOf(directory), 3, "the file is what it says it is");
  const records = opened(t, directory);
  assert.equal(records.password(), "scrypt$kept-by-part-2");
  for (const n of [1, 2]) {
    const kept = records.sessionByHash(hash(n));
    assert.equal(kept?.csrf, `csrf-${n}`);
    assert.equal(kept?.provedAtMs, n * 1000);
  }
  assert.deepEqual(
    records.recoveryCodes().map((code) => code.hash[0]),
    [12, 13],
    "the used code stays used",
  );
  assert.equal(records.recoveryCodesSaved(), true);
  assert.deepEqual(records.authenticator(), {
    secret: new Uint8Array(20).fill(7),
    createdAtMs: 5000,
    lastStep: 102,
  });
  assert.equal(records.useAuthenticatorStep(140), false, "the refused step stays refused");
  assert.equal(records.setting("default-set"), "fog-lamp");
  assert.deepEqual([...records.deviceNames()], [["d1", "Phone"]]);
  assert.deepEqual([...records.replacedDevices()], [["d0", "d1"]]);
  assert.deepEqual([...records.dismissed()], [[7, 4500]]);
  assert.deepEqual(records.passkeys(), [], "nobody added one");
  // And it works on.
  assert.equal(records.addPasskey(passkey(1), 6000, MOST), 1);
  records.close();
  assert.equal(versionOf(directory), 4);
  const again = opened(t, directory);
  assert.equal(
    again.passkeys()[0]?.name,
    "Passkey 1",
    "opened a second time, nothing is made anew",
  );
  assert.equal(again.authenticator()?.lastStep, 102);
  assert.equal(again.recoveryCodesLeft(), 2);
});

test("a file of version 1 goes through every upgrade in a row", (t) => {
  const directory = folder();
  versionOne(directory);
  const records = opened(t, directory);
  assert.equal(records.authenticator(), null);
  records.replaceRecoveryCodes([hash(1)], 10);
  records.setAuthenticator(hash(5), 100, 5000);
  assert.equal(records.authenticator()?.createdAtMs, 5000);
  assert.equal(records.sessionByHash(hash(9))?.provedAtMs, 0);
  assert.equal(records.addPasskey(passkey(1), 6000, MOST), 1);
  records.close();
  assert.equal(versionOf(directory), 4);
});

test("an upgrade that fails half-way leaves the file of the version it was", () => {
  const directory = folder();
  versionOne(directory);
  const file = path.join(directory, "db", "admin.sqlite");
  // The second upgrade cannot make a table that is there already, so the first must not stay either.
  const database = new DatabaseSync(file);
  database.exec("CREATE TABLE authenticator (id INTEGER PRIMARY KEY)");
  database.close();
  assert.throws(() => AdminRecords.open(directory));
  assert.equal(versionOf(directory), 1);
  const after = new DatabaseSync(file);
  const tables = after.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  after.close();
  assert.ok(!tables.some((row) => row.name === "recovery_codes"), "nothing of the first stayed");
  assert.ok(readdirSync(path.join(directory, "db")).includes("admin.sqlite"));
});

test("the authenticator: on with a secret, each step once and none before the last, off again", (t) => {
  const records = opened(t);
  records.createAccount("p", session(1), 1, MOST);
  assert.equal(records.authenticator(), null);
  assert.equal(records.useAuthenticatorStep(50), false, "off: nothing to use");
  assert.equal(records.removeAuthenticator(), false);
  records.setAuthenticator(hash(7), 100, 2000);
  assert.deepEqual(records.authenticator(), { secret: hash(7), createdAtMs: 2000, lastStep: 100 });
  assert.equal(records.useAuthenticatorStep(100), false, "the code that turned it on is used up");
  assert.equal(records.useAuthenticatorStep(99), false);
  assert.equal(records.useAuthenticatorStep(102), true);
  assert.equal(records.useAuthenticatorStep(102), false, "a code works once");
  assert.equal(records.useAuthenticatorStep(101), false, "and none from before it");
  // A step that was told to be of another time never opens, and the ones around it do.
  records.refuseAuthenticatorStep(105);
  records.refuseAuthenticatorStep(105);
  assert.equal(records.useAuthenticatorStep(105), false);
  assert.equal(records.authenticator()?.lastStep, 102);
  assert.equal(records.useAuthenticatorStep(106), true);
  // Another app in its place begins anew.
  records.refuseAuthenticatorStep(300);
  records.setAuthenticator(hash(8), 200, 3000);
  assert.deepEqual(records.authenticator(), { secret: hash(8), createdAtMs: 3000, lastStep: 200 });
  assert.equal(records.useAuthenticatorStep(300), true);
  assert.equal(records.removeAuthenticator(), true);
  assert.equal(records.authenticator(), null);
  assert.equal(records.password(), "p", "nothing else changed");
  assert.notEqual(records.sessionByHash(hash(1)), null);
});

test("passkeys: added once, listed, renamed, removed, and never more than the most", (t) => {
  const records = opened(t);
  records.createAccount("p", session(1), 1, MOST);
  assert.equal(records.passkeyCount(), 0);
  assert.equal(records.addPasskey(passkey(1, { counter: 5, backedUp: false }), 10, 2), 1);
  assert.equal(records.addPasskey(passkey(1, { name: "again" }), 11, 2), null, "not twice");
  const second = records.addPasskey(passkey(2, { transports: [] }), 12, 2) ?? 0;
  assert.ok(second > 1);
  assert.equal(records.addPasskey(passkey(3), 13, 2), null, "there are as many as may be");
  assert.deepEqual(records.passkeys(), [
    { id: 1, ...passkey(1, { counter: 5, backedUp: false }), createdAtMs: 10, lastUsedAtMs: null },
    { id: second, ...passkey(2, { transports: [] }), createdAtMs: 12, lastUsedAtMs: null },
  ]);
  assert.equal(records.passkeyByCredential(new Uint8Array(16).fill(2))?.id, second);
  assert.equal(records.passkeyByCredential(new Uint8Array(16).fill(9)), null);
  assert.equal(records.renamePasskey(second, "Laptop"), true);
  assert.equal(records.renamePasskey(99, "Nobody"), false);
  assert.equal(records.passkeys()[1]?.name, "Laptop");
  assert.equal(records.removePasskey(second), true);
  assert.equal(records.removePasskey(second), false);
  assert.equal(records.passkeyCount(), 1);
  // A number is never given a second time: what the page still shows can name no other passkey.
  assert.ok((records.addPasskey(passkey(2), 14, 2) ?? 0) > second);
  assert.equal(records.password(), "p", "nothing else changed");
});

test("a passkey's count must go on, a passkey that does not count stays at 0", (t) => {
  const records = opened(t);
  records.createAccount("p", session(1), 1, MOST);
  const counting = records.addPasskey(passkey(1, { counter: 5 }), 10, MOST) ?? 0;
  const still = records.addPasskey(passkey(2), 10, MOST) ?? 0;
  const use = (id: number, counter: number) => ({ id, counter, backedUp: false });
  assert.equal(records.usePasskey(use(counting, 5), 20), false, "the same count again");
  assert.equal(records.usePasskey(use(counting, 4), 20), false, "an earlier count");
  assert.equal(records.usePasskey(use(counting, 0), 20), false, "a count that began anew");
  assert.equal(records.passkeys()[0]?.lastUsedAtMs, null, "a refused one changes nothing");
  assert.equal(records.usePasskey(use(counting, 6), 21), true);
  assert.equal(records.usePasskey(use(counting, 6), 22), false, "a signature works once");
  assert.deepEqual([records.passkeys()[0]?.counter, records.passkeys()[0]?.lastUsedAtMs], [6, 21]);
  assert.equal(records.passkeys()[0]?.backedUp, false, "what it says now is kept");
  assert.equal(records.usePasskey(use(still, 0), 23), true);
  assert.equal(records.usePasskey(use(still, 0), 24), true, "one that does not count is taken");
  assert.equal(records.usePasskey(use(still, 3), 25), true, "and it may begin to count");
  assert.equal(records.usePasskey(use(still, 0), 26), false, "but then not stop");
  assert.equal(records.usePasskey(use(99, 1), 27), false, "no such passkey");
});

test("a passkey begins a session with the same stroke that writes its count", (t) => {
  const records = opened(t);
  const use = { id: 1, counter: 3, backedUp: true };
  assert.equal(records.addSessionByPasskey(use, session(2), null, 5, MOST), false, "no admin");
  records.createAccount("p", session(1), 1, MOST);
  assert.equal(records.addSessionByPasskey(use, session(2), null, 5, MOST), false, "no passkey");
  assert.equal(records.sessionByHash(hash(2)), null);
  records.addPasskey(passkey(1, { counter: 2 }), 4, MOST);
  const old = records.sessionByHash(hash(1));
  assert.equal(records.addSessionByPasskey(use, session(2), old?.id ?? null, 6, MOST), true);
  assert.equal(records.sessionByHash(hash(1)), null, "the one it replaces is over");
  assert.equal(records.sessionByHash(hash(2))?.provedAtMs, 6);
  assert.deepEqual([records.passkeys()[0]?.counter, records.passkeys()[0]?.lastUsedAtMs], [3, 6]);
  // The same signature again begins nothing, and one of a removed passkey neither.
  assert.equal(records.addSessionByPasskey(use, session(3), null, 7, MOST), false);
  assert.equal(records.sessionByHash(hash(3)), null);
  records.removePasskey(1);
  const later = { ...use, counter: 9 };
  assert.equal(records.addSessionByPasskey(later, session(3), null, 8, MOST), false);
  assert.equal(records.sessionByHash(hash(3)), null);
  assert.notEqual(records.sessionByHash(hash(2)), null);
});

test("a recovery code in place of the authenticator is used up with the session it begins", (t) => {
  const records = opened(t);
  records.createAccount("p", session(1), 1, MOST);
  records.replaceRecoveryCodes([hash(1), hash(2)], 2);
  const [code] = records.recoveryCodes();
  assert.ok(code !== undefined);
  assert.equal(records.addSession("other", session(2), null, 3, MOST, code.id), false);
  assert.equal(records.recoveryCodesLeft(), 2, "the password was another: no code is used");
  assert.equal(records.addSession("p", session(2), null, 3, MOST, code.id), true);
  assert.equal(records.recoveryCodesLeft(), 1);
  assert.equal(records.addSession("p", session(3), null, 4, MOST, code.id), false);
  assert.equal(records.sessionByHash(hash(3)), null, "the same code begins nothing twice");
});

test("a new set replaces every code, and is not saved until the owner says so", (t) => {
  const records = opened(t);
  records.createAccount("p", session(1), 1, MOST);
  assert.equal(records.recoveryCodesSaved(), false);
  records.replaceRecoveryCodes([hash(1), hash(2), hash(3)], 2);
  assert.deepEqual(
    records.recoveryCodes().map((code) => code.hash[0]),
    [1, 2, 3],
  );
  records.markRecoveryCodesSaved(3);
  assert.equal(records.recoveryCodesSaved(), true);
  records.replaceRecoveryCodes([hash(4), hash(5)], 4);
  assert.deepEqual(
    records.recoveryCodes().map((code) => code.hash[0]),
    [4, 5],
  );
  assert.equal(records.recoveryCodesSaved(), false, "the new ones were not seen to be saved");
  // The same code twice is one mistake too many: nothing of the set is kept.
  assert.throws(() => records.replaceRecoveryCodes([hash(6), hash(6)], 5));
  assert.equal(records.recoveryCodesLeft(), 2);
});

test("a code works once", (t) => {
  const records = opened(t);
  records.createAccount("p", session(1), 1, MOST);
  records.replaceRecoveryCodes([hash(1), hash(2)], 2);
  const [first] = records.recoveryCodes();
  assert.ok(first !== undefined);
  assert.equal(records.useRecoveryCode(first.id, 3), true);
  assert.equal(records.useRecoveryCode(first.id, 4), false);
  assert.equal(records.recoveryCodesLeft(), 1);
  assert.equal(records.password(), "p", "nothing else changed");
});

test("a reset by a recovery code uses it up, sets the password and leaves one new session", (t) => {
  const records = opened(t);
  records.createAccount("old", session(1), 1, MOST);
  records.addSession("old", session(2), null, 1, MOST);
  records.replaceRecoveryCodes([hash(1), hash(2)], 2);
  records.markRecoveryCodesSaved(2);
  records.setAuthenticator(hash(7), 100, 2);
  records.addPasskey(passkey(1), 2, MOST);
  const [code] = records.recoveryCodes();
  assert.ok(code !== undefined);
  const reset = { code: code.id, password: "new", session: session(3), dropCodes: false };
  assert.equal(records.resetAccount(reset, 50, MOST), true);
  assert.equal(records.password(), "new");
  assert.equal(records.sessionByHash(hash(1)), null);
  assert.equal(records.sessionByHash(hash(2)), null);
  assert.equal(records.sessionByHash(hash(3))?.provedAtMs, 50);
  assert.equal(records.recoveryCodesLeft(), 1);
  assert.equal(records.recoveryCodesSaved(), true, "the others are still the owner's");
  assert.equal(
    records.authenticator()?.lastStep,
    100,
    "a recovery code turns no authenticator off",
  );
  assert.equal(records.passkeyCount(), 1, "and removes no passkey");
  // The same code again changes nothing at all.
  const again = { ...reset, password: "third", session: session(4) };
  assert.equal(records.resetAccount(again, 60, MOST), false);
  assert.equal(records.password(), "new");
  assert.notEqual(records.sessionByHash(hash(3)), null);
  assert.equal(records.sessionByHash(hash(4)), null);
});

test("a reset by the server's code drops every recovery code, the authenticator and every passkey", (t) => {
  const records = opened(t);
  const reset = { code: null, password: "new", session: session(3), dropCodes: true };
  assert.equal(records.resetAccount(reset, 5, MOST), false, "there is no admin to reset");
  assert.equal(records.password(), null);
  records.createAccount("old", session(1), 1, MOST);
  records.replaceRecoveryCodes([hash(1), hash(2)], 2);
  records.markRecoveryCodesSaved(2);
  records.setSetting("default-set", "fog-lamp");
  records.nameDevice("d1", "Phone");
  records.setAuthenticator(hash(7), 100, 3);
  records.refuseAuthenticatorStep(400);
  records.addPasskey(passkey(1), 3, MOST);
  records.addPasskey(passkey(2), 3, MOST);
  assert.equal(records.resetAccount(reset, 5, MOST), true);
  assert.deepEqual(records.passkeys(), [], "every passkey is gone with the same stroke");
  assert.equal(records.password(), "new");
  assert.equal(records.authenticator(), null, "the authenticator is off with the same stroke");
  records.setAuthenticator(hash(8), 100, 6);
  assert.equal(records.useAuthenticatorStep(400), true, "and nothing of it is left behind");
  assert.equal(records.recoveryCodesLeft(), 0);
  assert.equal(records.recoveryCodesSaved(), false);
  assert.equal(records.sessionByHash(hash(1)), null);
  assert.notEqual(records.sessionByHash(hash(3)), null);
  assert.equal(records.setting("default-set"), "fog-lamp", "settings and names stay");
  assert.deepEqual([...records.deviceNames()], [["d1", "Phone"]]);
});

test("a new password by a passkey ends every session and keeps every other proof", (t) => {
  const records = opened(t);
  records.createAccount("old", session(1), 1, MOST);
  records.replaceRecoveryCodes([hash(1), hash(2)], 2);
  records.markRecoveryCodesSaved(2);
  records.setAuthenticator(hash(7), 100, 3);
  records.addPasskey(passkey(1), 3, MOST);
  const reset = { code: null, password: "new", session: session(3), dropCodes: false };
  assert.equal(records.resetAccount(reset, 5, MOST), true);
  assert.equal(records.password(), "new");
  assert.equal(records.sessionByHash(hash(1)), null);
  assert.equal(records.sessionByHash(hash(3))?.provedAtMs, 5);
  assert.equal(records.recoveryCodesLeft(), 2);
  assert.equal(records.recoveryCodesSaved(), true);
  assert.equal(records.authenticator()?.lastStep, 100);
  assert.equal(records.passkeyCount(), 1);
});

test("a session says when it last proved itself", (t) => {
  const records = opened(t);
  records.createAccount("p", session(1), 100, MOST);
  const made = records.sessionByHash(hash(1));
  assert.equal(made?.provedAtMs, 100);
  records.proveSession(made?.id ?? 0, 900);
  assert.equal(records.sessionByHash(hash(1))?.provedAtMs, 900);
  records.rotate(made?.id ?? 0, hash(2), hash(1), 950);
  assert.equal(records.sessionByHash(hash(2))?.provedAtMs, 900, "a new secret is no new proof");
});
