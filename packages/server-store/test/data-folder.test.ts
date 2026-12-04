/** Versions of the data folder: older ones brought forward, newer ones refused (spec 003, section 3). */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type ContentHash, toByteSize } from "@obsidockd/protocol";
import { AdminRecords } from "#src/admin-records.js";
import { filesBelow, readMeasured } from "#src/checked-copy.js";
import {
  DATA_DATABASES,
  inspectDataFolder,
  RESTORE_MARK,
  readDatabaseVersion,
  SAFETY_AREA,
} from "#src/data-folder.js";
import { Connection, JournalDatabase } from "#src/database.js";
import { JournalUnusableError } from "#src/errors.js";
import { FileEvidence } from "#src/evidence.js";
import { runSteps, type SchemaSteps, versionOf } from "#src/schema-steps.js";
import type { SqliteServerStore } from "#src/store.js";
import { type Expected, unpackFixture } from "./support/fixtures.js";
import { openOnDisk, Workspace } from "./support/kit-subject.js";
import { DEVICE, EPOCH, headOf, liveFiles, settle, VAULT } from "./support/writer.js";

const CHILD = fileURLToPath(new URL("./support/update-child.js", import.meta.url));
/** Every data folder a server ever wrote, oldest first. A new version adds one and removes none. */
const FIXTURES = [
  "folder-0-journal-2",
  "folder-1",
  "folder-2-plain-names",
  "folder-2-changed-names",
  "folder-2-clashing-names",
] as const;
const OLD = "folder-0-journal-2";
const JOURNAL_VERSION = DATA_DATABASES.find((one) => one.name === "journal")?.version ?? 0;

const workspace = new Workspace();
after(() => workspace.end());

function unpacked(name: string): { directory: string; expected: Expected } {
  const directory = workspace.directory();
  return { directory, expected: unpackFixture(name, directory) };
}

const fileOf = (directory: string, name: string): string =>
  path.join(directory, ...(DATA_DATABASES.find((one) => one.name === name)?.file ?? "").split("/"));

function setVersion(directory: string, name: string, version: number): void {
  const connection = new Connection(fileOf(directory, name));
  connection.exec(`PRAGMA user_version = ${version}`);
  connection.close();
}

/** The hash of every file of the folder that is a database or beside one. */
function databaseBytes(directory: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of filesBelow(directory)) {
    if (!name.startsWith("db/") && !name.startsWith("evidence/")) continue;
    if (name.endsWith("-shm") || name.includes("lock")) continue;
    out[name] = readMeasured(path.join(directory, ...name.split("/"))).sha256;
  }
  return out;
}

function safetyFolders(directory: string): string[] {
  const area = path.join(directory, SAFETY_AREA);
  return existsSync(area) ? readdirSync(area).map((name) => path.join(area, name)) : [];
}

/** Everything a fixture promised is still there, through the store that opened it. */
function assertHolds(store: SqliteServerStore, directory: string, expected: Expected): void {
  assert.equal(String(headOf(store)), expected.head, "the head");
  const live = Object.fromEntries(
    [...liveFiles(store)].map(([name, revision]) => [name, revision.contentHash.slice(7)]),
  );
  assert.deepEqual(live, expected.files, "the live files and their contents");
  const entries = store.entryRecords(VAULT);
  const revisions = entries.reduce((sum, entry) => sum + entry.revisions.length, 0);
  assert.equal(revisions, expected.revisions, "every version of every file");
  assert.deepEqual(store.checkContent(VAULT), [], "every content is whole");
  assert.equal(store.readPending(VAULT).length, expected.pending, "the waiting changes");
  // The upload that had one chunk of two goes on from there.
  const hash = uploadHash(directory);
  if (hash !== null) {
    const status = store.openUpload({
      vault: VAULT,
      device: DEVICE,
      epoch: EPOCH,
      hash,
      size: toByteSize(240),
      chunkSize: toByteSize(128),
    });
    assert.deepEqual([status.state, status.receivedChunks], ["open", [0]], "the upload");
  }
  settle(store);
  assert.deepEqual(store.scanDisk(VAULT), [], "the plain files are as the journal says");
  for (const [name, sha256] of Object.entries(expected.files)) {
    const file = path.join(directory, "vaults", VAULT, ...name.split("/"));
    assert.equal(readMeasured(file).sha256, sha256, `the plain file ${name}`);
  }
  for (const name of expected.deleted) {
    assert.equal(existsSync(path.join(directory, "vaults", VAULT, ...name.split("/"))), false);
  }
}

/** The one unfinished upload of a fixture, named by its folder. */
function uploadHash(directory: string): ContentHash | null {
  const row = new Connection(fileOf(directory, "journal"), { readOnly: true });
  try {
    const found = row.prepare("SELECT hash FROM uploads WHERE complete = 0").get() as
      | { hash: ContentHash }
      | undefined;
    return found?.hash ?? null;
  } finally {
    row.close();
  }
}

for (const name of FIXTURES) {
  test(`the data folder ${name} opens with all it held and ends at this server's versions`, () => {
    const { directory, expected } = unpacked(name);
    const older = DATA_DATABASES.filter((one) => (expected.versions[one.name] ?? 0) < one.version);
    const { store } = openOnDisk(workspace, directory);
    assert.deepEqual(
      store.safetyCopies.map((copy) => [copy.database, copy.from, copy.to]),
      older.map((one) => [one.name, expected.versions[one.name], one.version]),
      "a safety copy of each database that was older, and of no other",
    );
    for (const copy of store.safetyCopies) {
      assert.equal(readDatabaseVersion(copy.file), copy.from, "the copy holds the old version");
      const readme = readFileSync(path.join(path.dirname(copy.file), "README.txt"), "utf8");
      assert.match(readme, /before a newer version of the server changed/);
    }
    assert.equal(safetyFolders(directory).length, older.length > 0 ? 1 : 0);
    assertHolds(store, directory, expected);

    const evidence = new FileEvidence(directory, store);
    evidence.close();
    const admin = AdminRecords.open(directory);
    assert.equal(admin.password(), "fixture-password-hash", "the admin's account");
    assert.equal(admin.deviceNames().get(DEVICE), "The laptop");
    admin.close();
    store.close();
    assert.deepEqual(
      inspectDataFolder(directory).map((state) => state.age),
      ["current", "current", "current"],
    );

    const again = openOnDisk(workspace, directory).store;
    assert.deepEqual(again.safetyCopies, [], "a folder that is current is not copied again");
    assert.equal(safetyFolders(directory).length, older.length > 0 ? 1 : 0);
    again.close();
  });
}

test("the safety copy holds the journal as it was, and an older server's records", () => {
  const { directory, expected } = unpacked(OLD);
  const { store } = openOnDisk(workspace, directory);
  const [copy] = store.safetyCopies;
  store.close();
  assert.ok(copy !== undefined);
  const old = new Connection(copy.file, { readOnly: true });
  const count = old.prepare("SELECT count(*) AS n FROM revisions").get() as { n: number };
  // Schema 2 kept this index, and schema 3 has none of the name.
  const index = old
    .prepare("SELECT name FROM sqlite_schema WHERE name = 'plain_changes_pending'")
    .get();
  old.close();
  assert.equal(Number(count.n), expected.revisions);
  assert.ok(index !== undefined, "the copy is of the old schema");
});

test("a journal of a newer server is refused and no byte of any database changes", () => {
  const { directory } = unpacked("folder-1");
  setVersion(directory, "journal", 99);
  const before = databaseBytes(directory);
  assert.throws(
    () => openOnDisk(workspace, directory),
    (error: unknown) =>
      error instanceof JournalUnusableError &&
      /written by a newer version \(schema 99, this server knows \d+\)/.test(error.message),
  );
  assert.deepEqual(databaseBytes(directory), before);
  assert.deepEqual(safetyFolders(directory), []);
});

test("newer restore evidence is refused before the older journal beside it is touched", () => {
  const { directory, expected } = unpacked(OLD);
  setVersion(directory, "evidence", 7);
  const before = databaseBytes(directory);
  assert.throws(
    () => openOnDisk(workspace, directory),
    /the restore evidence was written by a newer version \(7, this server knows 1\)/,
  );
  assert.deepEqual(databaseBytes(directory), before);
  assert.equal(readDatabaseVersion(fileOf(directory, "journal")), expected.versions.journal);
  assert.deepEqual(safetyFolders(directory), [], "nothing was copied for an update that never ran");
});

test("newer admin data does not stop sync: the store opens, and the admin data is left as it is", () => {
  const { directory, expected } = unpacked("folder-1");
  setVersion(directory, "admin", 42);
  const bytes = readMeasured(fileOf(directory, "admin")).sha256;
  const { store } = openOnDisk(workspace, directory);
  assert.equal(String(headOf(store)), expected.head);
  assert.throws(() => AdminRecords.open(directory), /newer version/);
  store.close();
  assert.equal(readMeasured(fileOf(directory, "admin")).sha256, bytes);
});

test("a journal older than any step leads on from is refused, and nothing is copied", () => {
  const { directory } = unpacked(OLD);
  setVersion(directory, "journal", 1);
  assert.throws(() => openOnDisk(workspace, directory), /early test version \(schema 1/);
  assert.deepEqual(safetyFolders(directory), []);
});

test("no store opens on a folder a restore did not finish", () => {
  const { directory } = unpacked("folder-1");
  writeFileSync(path.join(directory, RESTORE_MARK), "begun");
  const before = databaseBytes(directory);
  assert.throws(
    () => openOnDisk(workspace, directory),
    /a restore into this folder did not finish/,
  );
  assert.deepEqual(databaseBytes(directory), before);
});

for (const moment of ["copy-started", "copy-made", "step-done"]) {
  test(`a server killed inside the update (${moment}) loses nothing, and the next start finishes it`, () => {
    const { directory, expected } = unpacked(OLD);
    const child = spawnSync(process.execPath, [CHILD, directory, moment], {
      encoding: "utf8",
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    assert.notEqual(child.status, 0, child.stderr);
    assert.doesNotMatch(child.stdout, /opened/, "the child was killed inside the update");
    assert.equal(
      readDatabaseVersion(fileOf(directory, "journal")),
      2,
      "the journal is whole at its old version",
    );

    const { store } = openOnDisk(workspace, directory);
    const copies = store.safetyCopies.filter((copy) => copy.database === "journal");
    assert.equal(copies.length, 1, "the next start copies again before it changes");
    assert.equal(readDatabaseVersion(copies[0]?.file ?? ""), 2);
    assertHolds(store, directory, expected);
    store.close();
    assert.equal(readDatabaseVersion(fileOf(directory, "journal")), JOURNAL_VERSION);
  });
}

test("after an update that finished in another process the next start changes nothing", () => {
  const { directory, expected } = unpacked(OLD);
  const child = spawnSync(process.execPath, [CHILD, directory, "none"], { encoding: "utf8" });
  assert.match(child.stdout, /opened/);
  const { store } = openOnDisk(workspace, directory);
  // The admin's data is brought forward by the admin's own opening, which that process never did.
  assert.deepEqual(
    store.safetyCopies.filter((copy) => copy.database !== "admin"),
    [],
  );
  assertHolds(store, directory, expected);
});

test("steps run one version at a time, and a step that fails leaves the database as it was", () => {
  const folder = workspace.directory();
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "steps.sqlite");
  const make = JournalDatabase.open(file, (write) => {
    write.run("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
    write.run("INSERT INTO notes (body) VALUES ('one'), ('two')");
    write.run("PRAGMA user_version = 1");
  });
  make.close();
  const ran: number[] = [];
  const steps: SchemaSteps = {
    1: (write) => {
      ran.push(1);
      write.run("ALTER TABLE notes ADD COLUMN size INTEGER NOT NULL DEFAULT 0");
    },
    2: (write) => {
      ran.push(2);
      write.run("UPDATE notes SET size = length(body)");
    },
    3: (write) => {
      ran.push(3);
      write.run("DELETE FROM notes");
      throw new Error("the third step fails");
    },
  };
  const read = (): unknown => {
    const database = JournalDatabase.open(file, () => {});
    const rows = database.read.all("SELECT * FROM notes ORDER BY id");
    const version = versionOf(database.read);
    database.close();
    return { version, rows: rows.map((row) => ({ ...row })) };
  };

  assert.throws(() => JournalDatabase.open(file, (write) => runSteps(write, steps, 4)), /third/);
  assert.deepEqual(ran, [1, 2, 3]);
  assert.deepEqual(read(), {
    version: 1,
    rows: [
      { id: 1n, body: "one" },
      { id: 2n, body: "two" },
    ],
  });

  const seen: number[] = [];
  const upTo3 = JournalDatabase.open(file, (write) =>
    runSteps(write, steps, 3, (moment) => {
      if (moment.at === "step-done") seen.push(moment.from);
    }),
  );
  upTo3.close();
  assert.deepEqual(seen, [1, 2], "each step in its turn");
  assert.deepEqual(read(), {
    version: 3,
    rows: [
      { id: 1n, body: "one", size: 3n },
      { id: 2n, body: "two", size: 3n },
    ],
  });
  assert.throws(
    () => JournalDatabase.open(file, (write) => runSteps(write, {}, 5)),
    /no step leads on from version 3/,
  );
});

test("the list of databases names the version each is made with", () => {
  const directory = workspace.directory();
  const { store } = openOnDisk(workspace, directory);
  new FileEvidence(directory, store).close();
  AdminRecords.open(directory).close();
  store.close();
  assert.deepEqual(
    inspectDataFolder(directory).map(({ database, found, age }) => [database.name, found, age]),
    DATA_DATABASES.map((database) => [database.name, database.version, "current"]),
    "raise ADMIN_DATA_VERSION in data-folder.ts together with the version in admin-records.ts",
  );
});
