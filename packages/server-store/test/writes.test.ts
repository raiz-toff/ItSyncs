/** What one new file costs on disk, and that the cheap ways lose nothing when the store dies in them. */
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { sha256ContentHash, toByteSize, toChunkIndex } from "@obsidockd/protocol";
import { FaultInjectingStorage } from "@obsidockd/protocol/testing";
import { JournalDatabase, SMALL_PAGE, type Write } from "#src/database.js";
import { stepArea } from "#src/names.js";
import { prepareSchema } from "#src/schema.js";
import { NodeStoreIo, type StoreIo } from "#src/storage.js";
import { KitStoreIo, SimulatedCrash } from "./support/kit-io.js";
import { openOnDisk, openSubject, type Subject, Workspace } from "./support/kit-subject.js";
import {
  at,
  commitFile,
  DEVICE,
  EPOCH,
  liveFiles,
  nextOperation,
  openVault,
  settle,
  text,
  transactionFor,
  VAULT,
} from "./support/writer.js";

const workspace = new Workspace();
after(() => workspace.end());

/** Passes every call on, and counts the bytes of content and the flushes. */
class CountingIo extends NodeStoreIo {
  written: string[] = [];
  flushes: string[] = [];

  override write(name: string, bytes: Uint8Array): void {
    super.write(name, bytes);
    this.written.push(`${name.split("/").slice(0, 2).join("/")} ${bytes.length}`);
  }

  override join(...args: Parameters<StoreIo["join"]>): ReturnType<StoreIo["join"]> {
    const joined = super.join(...args);
    this.written.push(`${args[1].split("/").slice(0, 2).join("/")} ${joined?.size}`);
    return joined;
  }

  override flushFile(name: string): void {
    super.flushFile(name);
    this.flushes.push(name);
  }
}

const uploadOf = (bytes: Uint8Array, chunkSize = 1 << 20) => ({
  vault: VAULT,
  device: DEVICE,
  epoch: EPOCH,
  hash: sha256ContentHash(bytes),
  size: toByteSize(bytes.length),
  chunkSize: toByteSize(chunkSize),
});

function putChunk(subject: Subject, bytes: Uint8Array, index: number, chunkSize = 1 << 20) {
  const { vault, device, epoch, hash } = uploadOf(bytes);
  const chunk = bytes.subarray(index * chunkSize, (index + 1) * chunkSize);
  const chunkHash = sha256ContentHash(chunk);
  const named = { vault, device, epoch, hash, index: toChunkIndex(index), chunkHash };
  return subject.store.putChunk({ ...named, bytes: chunk });
}

test("a new file of one chunk is written twice: one blob and one plain file, each flushed once", () => {
  const directory = workspace.directory();
  const io = new CountingIo(directory);
  const subject = openSubject(workspace, directory, io);
  openVault(subject.store);
  commitFile(subject.store, "notes/first.md", text("the directories are made by this one"));
  settle(subject.store);

  const bytes = text("a note ".repeat(50));
  io.written = [];
  io.flushes = [];
  subject.store.openUpload(uploadOf(bytes));
  assert.equal(putChunk(subject, bytes, 0).state, "complete");
  const hash = sha256ContentHash(bytes);
  const change = { before: null, to: at("notes/a.md"), hash, size: bytes.length };
  const commit = subject.store.commit(transactionFor(subject.store, [change], nextOperation()));
  assert.equal(typeof commit, "object");
  settle(subject.store);

  assert.deepEqual(io.written, ["blobs/.tmp 350", "vaults/.obsidockd-tmp 350"]);
  assert.equal(io.flushes.length, 2, io.flushes.join(", "));
  assert.deepEqual(subject.diskRead(VAULT, at("notes/a.md")), bytes);
});

/** Runs `act` with the store dying at each of its writes in turn, on storage that loses the unflushed. */
function everyDeath(
  build: (subject: Subject) => void,
  act: (subject: Subject) => void,
  check: (subject: Subject, storage: StoreIo) => void,
): void {
  for (let writes = 0; writes < 200; writes++) {
    const storage = new FaultInjectingStorage();
    const directory = workspace.directory();
    const subject = openSubject(workspace, directory, new KitStoreIo(storage, "store"));
    openVault(subject.store);
    build(subject);
    subject.io.crashAfter(writes);
    let died = false;
    try {
      act(subject);
    } catch (error) {
      if (!(error instanceof SimulatedCrash)) throw error;
      died = true;
    }
    subject.store.close();
    storage.crash();
    const again = new KitStoreIo(storage, "store");
    const reopened = openSubject(workspace, directory, again);
    check(reopened, again);
    reopened.store.close();
    if (!died) {
      assert.ok(writes > 4, `${writes} deaths`);
      return;
    }
  }
  throw new Error("the call never ran to its end");
}

test("a store that dies while it puts a new file in an empty place finishes at the next start", () => {
  const bytes = text("new");
  everyDeath(
    (subject) => commitFile(subject.store, "notes/deep/a.md", bytes),
    ({ store }) => settle(store),
    (subject, storage) => {
      settle(subject.store);
      assert.deepEqual(subject.diskRead(VAULT, at("notes/deep/a.md")), bytes);
      const left = stepArea("temporary", VAULT);
      if (storage.kind(left) === "directory") assert.deepEqual(storage.list(left), []);
      assert.deepEqual(subject.store.displacedContents(VAULT), []);
      assert.deepEqual(subject.store.scanDisk(VAULT), []);
    },
  );
});

test("an edit that lands where a new file goes stays, whenever the store dies", () => {
  const bytes = text("new");
  const edit = text("of the user");
  everyDeath(
    (subject) => commitFile(subject.store, "a.md", bytes),
    (subject) => {
      subject.landEditAfterCheck(VAULT, at("a.md"), edit);
      const step = subject.store.readPending(VAULT)[0];
      assert.ok(step);
      assert.deepEqual(subject.store.applyPlainFile(step), {
        kind: "failed",
        cause: "disk-changed",
      });
    },
    (subject) => {
      const found = subject.diskRead(VAULT, at("a.md"));
      for (const step of subject.store.readPending(VAULT)) subject.store.applyPlainFile(step);
      assert.deepEqual(subject.diskRead(VAULT, at("a.md")), found ?? bytes);
    },
  );
});

for (const chunkSize of [64, 5, 3]) {
  const chunks = Math.ceil(8 / chunkSize);
  test(`a store that dies inside the last of ${chunks} chunks keeps those before it`, () => {
    const bytes = text("abcdefgh");
    // The chunk that ends the upload is the first one, so others are joined after it.
    const others = Array.from({ length: chunks - 1 }, (_, index) => index + 1);
    everyDeath(
      (subject) => {
        subject.store.openUpload(uploadOf(bytes, chunkSize));
        for (const index of others) putChunk(subject, bytes, index, chunkSize);
      },
      (subject) => {
        assert.equal(putChunk(subject, bytes, 0, chunkSize).state, "complete");
      },
      (subject) => {
        const status = subject.store.openUpload(uploadOf(bytes, chunkSize));
        if (status.state !== "complete") {
          assert.deepEqual(status.receivedChunks, others);
          assert.equal(putChunk(subject, bytes, 0, chunkSize).state, "complete");
        }
        const { hash, size, vault } = uploadOf(bytes);
        const offset = toByteSize(0);
        assert.deepEqual(subject.store.readContent({ vault, hash, offset, length: size }), bytes);
      },
    );
  });
}

test("an upload of one chunk with other content than it names holds nothing and starts again", () => {
  const subject = openOnDisk(workspace);
  openVault(subject.store);
  const bytes = text("abcdefgh");
  const claimed = sha256ContentHash(text("something"));
  subject.store.openUpload({ ...uploadOf(bytes), hash: claimed });
  const put = subject.store.putChunk({
    vault: VAULT,
    device: DEVICE,
    epoch: EPOCH,
    hash: claimed,
    index: toChunkIndex(0),
    chunkHash: sha256ContentHash(bytes),
    bytes,
  });
  assert.equal(put.state, "assembled-hash-mismatch");
  assert.equal(subject.store.contentHeld(VAULT, claimed), false);
  assert.deepEqual(readdirSync(path.join(subject.directory, "blobs", ".tmp")), []);
});

// The database.

const journalOf = (directory: string): string => path.join(directory, "db", "obsidockd.sqlite");
const openRaw = (directory: string) => JournalDatabase.open(journalOf(directory), () => {});

test("a new journal has small pages, and is as durable as before", () => {
  const { store, directory } = openOnDisk(workspace);
  for (const settings of store.connectionSettings()) {
    assert.deepEqual(settings, { journalMode: "wal", synchronous: "full" });
  }
  store.close();
  const database = openRaw(directory);
  assert.equal(database.read.get("PRAGMA page_size")?.page_size, BigInt(SMALL_PAGE));
  database.close();
});

const readPlainAt = (subject: Subject, name: string) =>
  subject.store.readOpFacts({
    vault: VAULT,
    operationId: nextOperation(),
    file: null,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
    plainAt: [at(name)],
  }).plainChanges;

/** What version 2 had where version 3 has something else. */
const AS_VERSION_2 = [
  "DROP INDEX plain_changes_pending_source",
  "DROP INDEX plain_changes_by_source",
  `CREATE INDEX plain_changes_pending ON plain_changes (vault, seq, ordinal, file)
     WHERE state = 'pending'`,
  `CREATE INDEX plain_changes_pending_source ON plain_changes (vault, from_path)
     WHERE state = 'pending'`,
  "CREATE INDEX plain_changes_by_source ON plain_changes (vault, from_path)",
  ...(
    [
      [
        "entry_revisions",
        "vault TEXT NOT NULL, seq INTEGER NOT NULL, position INTEGER NOT NULL, revision TEXT NOT NULL",
        "vault, seq, position",
      ],
      [
        "positions",
        "vault TEXT NOT NULL, seq INTEGER NOT NULL, check_value TEXT NOT NULL",
        "vault, seq",
      ],
      [
        "blobs",
        "vault TEXT NOT NULL, hash TEXT NOT NULL, size INTEGER NOT NULL, state TEXT NOT NULL",
        "vault, hash",
      ],
      [
        "uploads",
        `vault TEXT NOT NULL, device TEXT NOT NULL, hash TEXT NOT NULL, epoch TEXT NOT NULL,
         complete INTEGER NOT NULL, record TEXT NOT NULL`,
        "vault, device, hash, epoch",
      ],
    ] as const
  ).flatMap(([table, columns, key]) => {
    const names = columns.split(",").map((column) => column.trim().split(" ")[0]);
    return [
      `CREATE TABLE old_${table} (${columns}, PRIMARY KEY (${key}))`,
      `INSERT INTO old_${table} (${names}) SELECT ${names} FROM ${table}`,
      `DROP TABLE ${table}`,
      `ALTER TABLE old_${table} RENAME TO ${table}`,
    ];
  }),
  "CREATE INDEX entry_revisions_by_revision ON entry_revisions (vault, revision, seq)",
  "CREATE INDEX uploads_by_hash ON uploads (vault, hash)",
  "CREATE INDEX uploads_unfinished ON uploads (device) WHERE complete = 0",
  // Version 2 knew nothing of the key rules.
  "DROP TABLE key_rules",
  "DROP TABLE name_clashes",
];

test("a journal of version 2 is brought up to date and keeps all it holds", () => {
  const subject = openOnDisk(workspace);
  const { store, directory } = subject;
  openVault(store);
  const first = commitFile(store, "a.md", text("one"));
  settle(store);
  const moved = { before: first, to: at("c.md"), hash: first.contentHash, size: first.size };
  store.commit(transactionFor(store, [moved], nextOperation()));
  commitFile(store, "b.md", text("two"));
  const half = text("abcdefgh");
  store.openUpload(uploadOf(half, 4));
  putChunk(subject, half, 1, 4);
  store.close();

  const made = JournalDatabase.open(journalOf(directory), (write) => {
    for (const statement of AS_VERSION_2) write.run(statement);
    write.run("PRAGMA user_version = 2");
  });
  made.close();
  const versionOf = (): unknown => {
    const database = openRaw(directory);
    const version = database.read.get("PRAGMA user_version")?.user_version;
    database.close();
    return version;
  };
  const dies = (write: Write): void => {
    prepareSchema(write);
    throw new SimulatedCrash();
  };
  assert.throws(() => JournalDatabase.open(journalOf(directory), dies), SimulatedCrash);
  assert.equal(versionOf(), 2n, "all of the upgrade or none of it");

  const upgraded = openOnDisk(workspace, directory);
  assert.deepEqual([...liveFiles(upgraded.store).keys()].sort(), [at("b.md"), at("c.md")]);
  assert.equal(upgraded.store.readPending(VAULT).length, 2);
  assert.equal(readPlainAt(upgraded, "a.md")?.length, 2, "by its source and by its target");
  settle(upgraded.store);
  assert.equal(readPlainAt(upgraded, "a.md")?.length, 2, "applied ones too");
  assert.deepEqual(upgraded.store.scanDisk(VAULT), []);
  assert.deepEqual(upgraded.store.checkContent(VAULT), []);
  assert.deepEqual(upgraded.store.openUpload(uploadOf(half, 4)).receivedChunks, [1]);
  assert.equal(putChunk(upgraded, half, 0, 4).state, "complete");
  upgraded.store.close();

  const fresh = openOnDisk(workspace);
  fresh.store.close();
  const schemaOf = (at: string) => {
    const database = openRaw(at);
    const rows = database.read.all(
      "SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name",
    );
    const found = rows.map((row) => [row.name, String(row.sql).replace(/\s+/g, " ")]);
    const version = database.read.get("PRAGMA user_version")?.user_version;
    database.close();
    return { found, version };
  };
  assert.deepEqual(schemaOf(directory), schemaOf(fresh.directory));
});

test("a search for copies, for changes at a path or for pending ones does not go through the vault", () => {
  const { store, directory } = openOnDisk(workspace);
  store.close();
  const database = openRaw(directory);
  for (const [table, index, column, only] of [
    ["plain_changes", "plain_changes_by_source", "from_path", ""],
    ["plain_changes", "plain_changes_by_target", "to_path", ""],
    ["plain_changes", "plain_changes_pending_source", "from_path", "AND state = 'pending'"],
    ["plain_changes", "plain_changes_pending_target", "to_path", "AND state = 'pending'"],
    ["files", "files_by_copied_file", "copy_of_file", ""],
    ["files", "files_by_copied_key", "copy_of_key", ""],
  ]) {
    const plan = database.read.all(
      `EXPLAIN QUERY PLAN SELECT * FROM ${table} INDEXED BY ${index}
       WHERE vault = ? AND ${column} = ? ${only}`,
    );
    assert.ok(
      plan.some((row) => String(row.detail).includes(`(vault=? AND ${column}=?)`)),
      `${index}: ${plan.map((row) => row.detail).join("; ")}`,
    );
  }
  database.close();
});
