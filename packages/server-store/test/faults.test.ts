/** A full disk, a refused write, a lost or damaged blob, a second server, a lost journal. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type ContentHash,
  sha256ContentHash,
  toByteSize,
  toChunkIndex,
  toSafeCount,
  toSeq,
} from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import { deriveFindingId as coreFindingId } from "@obsidockd/server-core/testing";
import { deriveFindingId } from "#src/commit.js";
import { JournalDatabase } from "#src/database.js";
import {
  ContentDamagedError,
  ContentNotHeldError,
  JournalUnusableError,
  StoreIoError,
  StoreLockedError,
  type StoreProblem,
} from "#src/errors.js";
import { blobName, plainName } from "#src/names.js";
import { NodeStoreIo } from "#src/storage.js";
import { SqliteServerStore } from "#src/store.js";
import { FaultyIo } from "./support/kit-io.js";
import { openOnDisk, ROOMY, type Subject, Workspace } from "./support/kit-subject.js";
import {
  at,
  commitFile,
  DEVICE,
  EPOCH,
  headOf,
  liveFiles,
  nextOperation,
  openVault,
  putContent,
  settle,
  text,
  transactionFor,
  VAULT,
} from "./support/writer.js";

const workspace = new Workspace();
after(() => workspace.end());

function vaultOnDisk(): Subject {
  const subject = openOnDisk(workspace);
  openVault(subject.store);
  return subject;
}

const readAll = (store: SqliteServerStore, hash: ContentHash): Uint8Array =>
  store.readContent({ vault: VAULT, hash, offset: toByteSize(0), length: toByteSize(1 << 20) });

/** Every file below the directory but the journal's, with its bytes. */
function diskState(directory: string, inside = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of readdirSync(path.join(directory, inside), { withFileTypes: true })) {
    const name = inside === "" ? entry.name : `${inside}/${entry.name}`;
    if (name === "db") continue;
    if (!entry.isDirectory()) {
      out.set(name, readFileSync(path.join(directory, name)).toString("hex"));
      continue;
    }
    for (const [below, bytes] of diskState(directory, name)) out.set(below, bytes);
  }
  return out;
}

/** The journal as a device and a decision would see it. */
function journalState(store: SqliteServerStore): unknown {
  const page = store.readPage({
    vault: VAULT,
    after: toSeq(0n),
    memberOffset: null,
    pageSize: toSafeCount(1000),
  });
  return {
    vaults: store.loadBoot().vaults,
    entries: page.entries,
    pending: store.readPending(VAULT),
    files: [...liveFiles(store)],
    findings: store.findingRecords(VAULT),
  };
}

/** Runs `act` with each of its writes failing in turn, until it runs to its end. */
function everyFailure(
  code: string,
  build: () => Subject,
  act: (subject: Subject) => void,
  check: (subject: Subject) => void,
): number {
  for (let writes = 0; writes < 200; writes++) {
    const subject = build();
    subject.io.failWriteAfter(writes, code);
    act(subject);
    if (!subject.io.failed) return writes;
    check(subject);
    subject.store.close();
  }
  throw new Error("the call never ran to its end");
}

for (const code of ["ENOSPC", "EACCES"]) {
  test(`${code} while storing content is reported, and nothing is held`, () => {
    const bytes = text("new content");
    const hash = sha256ContentHash(bytes);
    const failures = everyFailure(
      code,
      vaultOnDisk,
      ({ store, io }) => {
        try {
          putContent(store, bytes);
        } catch (error) {
          assert.ok(error instanceof StoreIoError && error.code === code, String(error));
          assert.ok(io.failed);
        }
      },
      ({ store, directory }) => {
        assert.equal(store.contentHeld(VAULT, hash), false, "nothing is held");
        assert.throws(() => readAll(store, hash), ContentNotHeldError);
        const leftovers = [...diskState(directory).keys()].filter((name) => name.includes(".tmp/"));
        assert.ok(leftovers.length <= 1, "at most the temporary file that could not be removed");
        assert.equal(putContent(store, bytes), hash, "the same call works once there is room");
        assert.deepEqual(readAll(store, hash), bytes);
      },
    );
    assert.ok(failures > 4, `${failures} writes failed`);
  });

  test(`${code} while storing a chunk is reported, and the chunk is not received`, () => {
    const bytes = text("abcdefgh");
    const key = { vault: VAULT, device: DEVICE, epoch: EPOCH, hash: sha256ContentHash(bytes) };
    const open = { ...key, size: toByteSize(8), chunkSize: toByteSize(4) };
    const put = (subject: Subject, index: number) => {
      const chunk = bytes.subarray(index * 4, index * 4 + 4);
      const chunkHash = sha256ContentHash(chunk);
      return subject.store.putChunk({
        ...key,
        index: toChunkIndex(index),
        chunkHash,
        bytes: chunk,
      });
    };
    const failures = everyFailure(
      code,
      () => {
        const subject = vaultOnDisk();
        subject.store.openUpload(open);
        put(subject, 0);
        return subject;
      },
      (subject) => {
        try {
          put(subject, 1);
        } catch (error) {
          assert.ok(error instanceof StoreIoError && error.code === code, String(error));
        }
      },
      (subject) => {
        const status = subject.store.openUpload(open);
        // The chunks are only cleared away once the whole content is held.
        if (status.state === "complete") {
          assert.deepEqual(readAll(subject.store, key.hash), bytes);
          return;
        }
        assert.deepEqual(status.receivedChunks, [0], "only the first chunk is received");
        assert.equal(put(subject, 1).state, "complete", "the same call works once there is room");
        assert.deepEqual(readAll(subject.store, key.hash), bytes);
      },
    );
    assert.ok(failures > 6, `${failures} writes failed`);
  });

  test(`${code} inside a plain-file step fails the step and undoes it`, () => {
    const failures = everyFailure(
      code,
      () => {
        const subject = vaultOnDisk();
        const first = commitFile(subject.store, "notes/a.md", text("first"));
        settle(subject.store);
        commitFile(subject.store, "notes/a.md", text("second"), first);
        return subject;
      },
      ({ store, io }) => {
        const [step] = store.readPending(VAULT);
        assert.ok(step);
        const result = store.applyPlainFile(step);
        // Failing to clear up after a step that applied does not fail it.
        if (result.kind === "applied") return;
        assert.deepEqual(result, { kind: "failed", cause: "io" });
        assert.ok(io.failed);
      },
      (subject) => {
        const { store } = subject;
        const onDisk = Buffer.from(subject.diskRead(VAULT, at("notes/a.md")) as Uint8Array);
        const pending = store.readPending(VAULT).length;
        if (pending === 1) {
          // A failure after the rename leaves the new bytes, and the step still to finish.
          assert.ok(["first", "second"].includes(onDisk.toString()), onDisk.toString());
        } else assert.equal(onDisk.toString(), "second");
        settle(store);
        assert.deepEqual(subject.diskRead(VAULT, at("notes/a.md")), text("second"));
        const reopened = subject.reopen();
        assert.deepEqual(reopened.store.scanDisk(VAULT), [], "the tree and the journal agree");
        assert.deepEqual(reopened.store.displacedContents(VAULT), [], "nothing stays aside");
        reopened.store.close();
      },
    );
    assert.ok(failures > 6, `${failures} writes failed`);
  });
}

test("a step whose undo fails too ends the store, and the next start puts it right", () => {
  const subject = vaultOnDisk();
  const first = commitFile(subject.store, "a.md", text("first"));
  settle(subject.store);
  commitFile(subject.store, "a.md", text("second"), first);
  subject.store.close();

  /** Fails every rename into the vault tree. */
  class NoRenameHome extends FaultyIo {
    override rename(from: string, to: string): void {
      if (to === plainName(VAULT, at("a.md"))) {
        throw Object.assign(new Error("the disk is gone"), { code: "EIO" });
      }
      super.rename(from, to);
    }
  }
  const { directory } = subject;
  const broken = SqliteServerStore.open({
    directory,
    paths: new ScriptedPathPolicy(),
    diskSpace: () => ROOMY,
    io: new NoRenameHome(new NodeStoreIo(directory)),
  });
  const [step] = broken.readPending(VAULT);
  assert.ok(step);
  assert.throws(() => broken.applyPlainFile(step), StoreIoError);
  assert.equal(broken.displacedContents(VAULT).length, 1, "the old file is safe aside");
  assert.throws(() => broken.applyPlainFile(step), "a second try loses nothing");
  assert.equal(broken.displacedContents(VAULT).length, 1, "the old file is still safe aside");
  broken.close();

  const reopened = openOnDisk(workspace, directory);
  assert.deepEqual(reopened.diskRead(VAULT, at("a.md")), text("first"), "the old file is back");
  settle(reopened.store);
  assert.deepEqual(reopened.diskRead(VAULT, at("a.md")), text("second"));
  assert.deepEqual(reopened.store.displacedContents(VAULT), []);
});

test("a full database commits nothing of a transaction and says so", () => {
  const opened: JournalDatabase[] = [];
  const open = JournalDatabase.open;
  JournalDatabase.open = (...args) => {
    const database = open.call(JournalDatabase, ...args);
    opened.push(database);
    return database;
  };
  let subject: Subject;
  try {
    subject = vaultOnDisk();
  } finally {
    JournalDatabase.open = open;
  }
  const { store } = subject;
  const [database] = opened;
  assert.ok(database);
  const limit = (pages: number) =>
    database.transaction((write) => write.get(`PRAGMA max_page_count = ${pages}`));
  const bytes = text("x");
  const hash = putContent(store, bytes);
  const changes = Array.from({ length: 400 }, (_, index) => ({
    before: null,
    to: at(`folder/${"long name ".repeat(20)}${index}.md`),
    hash,
    size: bytes.length,
  }));
  const before = journalState(store);
  limit(1);
  const transaction = transactionFor(store, changes, nextOperation());
  assert.throws(
    () => store.commit(transaction),
    (error) => error instanceof StoreIoError && error.code === "SQLITE_FULL",
  );
  assert.deepEqual(journalState(store), before, "nothing was committed");
  const reopened = subject.reopen();
  assert.deepEqual(journalState(reopened.store), before, "nothing was committed durably");
  assert.ok(typeof reopened.store.commit(transaction) === "object", "it commits with room");
  assert.equal(reopened.store.readPending(VAULT).length, 400);
});

test("a read-only blob store refuses content and commits nothing", () => {
  const subject = vaultOnDisk();
  const before = journalState(subject.store);
  subject.io.failWriteAfter(0, "EROFS");
  assert.throws(
    () => putContent(subject.store, text("refused")),
    (error) => error instanceof StoreIoError && error.code === "EROFS",
  );
  const transaction = transactionFor(
    subject.store,
    [{ before: null, to: at("a.md"), hash: sha256ContentHash(text("refused")), size: 7 }],
    nextOperation(),
  );
  assert.equal(subject.store.commit(transaction), "content-gone");
  assert.deepEqual(journalState(subject.store), before);
});

test("a nearly full disk reports the quota as reached", () => {
  const directory = workspace.directory();
  let space = { free: 100 * 2 ** 30, total: 200 * 2 ** 30 };
  const store = SqliteServerStore.open({
    directory,
    paths: new ScriptedPathPolicy(),
    diskSpace: () => space,
  });
  workspace.opened(store);
  openVault(store);
  const reached = () =>
    store.readOpFacts({
      vault: VAULT,
      operationId: nextOperation(),
      file: null,
      revisions: [],
      paths: [],
      canonicalKeys: [],
      hashes: [],
    }).quotaReached;
  assert.equal(reached(), false);
  space = { free: 9 * 2 ** 30, total: 200 * 2 ** 30 };
  assert.equal(reached(), true, "below 5 percent");
  space = { free: 2 ** 30 - 1, total: 2 ** 31 };
  assert.equal(reached(), true, "below 1 GiB");
});

function problemsOf(directory: string): { store: SqliteServerStore; problems: StoreProblem[] } {
  const problems: StoreProblem[] = [];
  const store = SqliteServerStore.open({
    directory,
    paths: new ScriptedPathPolicy(),
    diskSpace: () => ROOMY,
    onProblem: (problem) => problems.push(problem),
  });
  workspace.opened(store);
  return { store, problems };
}

test("a corrupt blob is detected, is held no more, and can be stored again", () => {
  const subject = vaultOnDisk();
  const bytes = text("precious");
  const revision = commitFile(subject.store, "a.md", bytes);
  const hash = revision.contentHash;
  subject.store.close();
  const file = path.join(subject.directory, blobName(VAULT, hash));
  writeFileSync(file, text("pRecious"));

  const { store, problems } = problemsOf(subject.directory);
  assert.throws(() => readAll(store, hash), ContentDamagedError);
  assert.deepEqual(problems, [{ kind: "blob-corrupt", vault: VAULT, hash }]);
  assert.equal(store.contentHeld(VAULT, hash), false);
  assert.deepEqual(store.checkContent(VAULT), [{ hash, damage: "corrupt" }]);
  const [step] = store.readPending(VAULT);
  assert.ok(step);
  assert.deepEqual(store.applyPlainFile(step), { kind: "failed", cause: "io" });
  assert.deepEqual(liveFiles(store).get(at("a.md"))?.contentHash, hash, "the journal is unchanged");
  const upload = store.openUpload({
    vault: VAULT,
    device: DEVICE,
    epoch: EPOCH,
    hash,
    size: toByteSize(bytes.length),
    chunkSize: toByteSize(64),
  });
  assert.equal(upload.state, "open", "a device is asked for it again");
  store.close();

  const again = problemsOf(subject.directory).store;
  assert.equal(again.contentHeld(VAULT, hash), false, "a restart does not hide the damage");
  putContent(again, bytes);
  assert.deepEqual(readAll(again, hash), bytes);
  assert.deepEqual(again.applyPlainFile(step), { kind: "applied" });
  assert.deepEqual(again.checkContent(VAULT), []);
});

test("a missing blob is detected, and a commit naming it commits nothing", () => {
  const subject = vaultOnDisk();
  const hash = putContent(subject.store, text("gone soon"));
  subject.store.close();
  const file = path.join(subject.directory, blobName(VAULT, hash));
  const kept = readFileSync(file);
  rmSync(file);

  const { store, problems } = problemsOf(subject.directory);
  const change = { before: null, to: at("a.md"), hash, size: 9 };
  const before = journalState(store);
  assert.equal(
    store.commit(transactionFor(store, [change], nextOperation())),
    "content-gone",
    "the transaction names content that is not held",
  );
  assert.deepEqual(journalState(store), before);
  assert.deepEqual(problems, [{ kind: "blob-missing", vault: VAULT, hash }]);
  assert.throws(() => readAll(store, hash), ContentDamagedError);
  assert.deepEqual(store.checkContent(VAULT), [{ hash, damage: "missing" }]);
  // An owner who puts the file back from a backup needs no more than that.
  writeFileSync(file, kept);
  assert.deepEqual(store.checkContent(VAULT), []);
  assert.ok(typeof store.commit(transactionFor(store, [change], nextOperation())) === "object");
});

test("a blob cut short is not held", () => {
  const subject = vaultOnDisk();
  const hash = putContent(subject.store, text("whole content"));
  writeFileSync(path.join(subject.directory, blobName(VAULT, hash)), text("whole"));
  assert.equal(subject.store.contentHeld(VAULT, hash), false);
  assert.throws(() => readAll(subject.store, hash), ContentDamagedError);
});

test("an upload whose chunk file was lost starts again", () => {
  const { store, directory } = vaultOnDisk();
  const bytes = text("abcdefgh");
  const key = { vault: VAULT, device: DEVICE, epoch: EPOCH, hash: sha256ContentHash(bytes) };
  const open = { ...key, size: toByteSize(8), chunkSize: toByteSize(4) };
  const put = (index: number) => {
    const chunk = bytes.subarray(index * 4, index * 4 + 4);
    const chunkHash = sha256ContentHash(chunk);
    return store.putChunk({ ...key, index: toChunkIndex(index), chunkHash, bytes: chunk });
  };
  store.openUpload(open);
  put(0);
  const [chunk] = [...diskState(directory).keys()].filter((name) => name.includes("uploads/"));
  assert.ok(chunk);
  rmSync(path.join(directory, chunk));
  assert.equal(put(1).state, "assembled-hash-mismatch");
  assert.equal(store.contentHeld(VAULT, key.hash), false);
  put(0);
  assert.equal(put(1).state, "complete");
  assert.deepEqual(readAll(store, key.hash), bytes);
});

test("an upload ends 7 days after its last chunk, and its chunks go", () => {
  const directory = workspace.directory();
  let nowMs = 1000;
  const store = SqliteServerStore.open({
    directory,
    paths: new ScriptedPathPolicy(),
    diskSpace: () => ROOMY,
    nowMs: () => nowMs,
  });
  workspace.opened(store);
  openVault(store);
  const bytes = text("abcdefgh");
  const key = { vault: VAULT, device: DEVICE, epoch: EPOCH, hash: sha256ContentHash(bytes) };
  const open = { ...key, size: toByteSize(8), chunkSize: toByteSize(4) };
  const chunk = {
    ...key,
    index: toChunkIndex(0),
    chunkHash: sha256ContentHash(bytes.subarray(0, 4)),
    bytes: bytes.subarray(0, 4),
  };
  store.openUpload(open);
  store.putChunk(chunk);
  nowMs += 7 * 24 * 60 * 60 * 1000;
  assert.deepEqual(store.openUpload(open).receivedChunks, [0], "after exactly 7 days");
  nowMs += 1;
  assert.equal(store.putChunk(chunk).state, "expired");
  assert.equal(store.openUpload(open).state, "expired");
  assert.deepEqual(
    [...diskState(directory).keys()].filter((name) => name.includes("uploads/")),
    [],
  );
  assert.deepEqual(store.openUpload(open).receivedChunks, [], "a new session");
});

test("a second store on the same directory is refused, in this process and in another", async () => {
  const subject = vaultOnDisk();
  const { directory } = subject;
  assert.throws(() => openOnDisk(workspace, directory), StoreLockedError);
  subject.store.close();
  openOnDisk(workspace, directory).store.close();

  const child = fileURLToPath(new URL("./support/crash-child.js", import.meta.url));
  const other = spawn(process.execPath, [child, directory, "1", "-1"], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  const ended = new Promise((resolve) => other.once("close", resolve));
  await new Promise((resolve) => other.stdout.once("data", resolve));
  other.stdout.resume();
  assert.throws(() => openOnDisk(workspace, directory), StoreLockedError);
  other.kill("SIGKILL");
  await ended;
  assert.ok(headOf(openOnDisk(workspace, directory).store) >= 0n, "a dead server holds no lock");
});

test("a lost, empty or damaged journal beside data is refused and nothing is made", () => {
  const subject = vaultOnDisk();
  commitFile(subject.store, "a.md", text("kept"));
  settle(subject.store);
  subject.store.close();
  const { directory } = subject;
  const journal = path.join(directory, "db", "obsidockd.sqlite");
  const whole = readFileSync(journal);
  const before = diskState(directory);
  for (const suffix of ["-wal", "-shm"]) rmSync(`${journal}${suffix}`, { force: true });

  rmSync(journal);
  assert.throws(() => openOnDisk(workspace, directory), JournalUnusableError, "a lost journal");
  assert.equal(existsSync(journal), false, "no journal was made");
  writeFileSync(journal, "");
  assert.throws(() => openOnDisk(workspace, directory), JournalUnusableError, "an empty journal");
  assert.equal(readFileSync(journal).length, 0, "the journal is untouched");
  writeFileSync(journal, "this is not a database, and it is long enough to look at".repeat(100));
  assert.throws(() => openOnDisk(workspace, directory), JournalUnusableError, "a damaged journal");
  assert.deepEqual(diskState(directory), before, "no file changed");
  writeFileSync(journal, whole);
  const { store } = openOnDisk(workspace, directory);
  assert.deepEqual([...liveFiles(store).keys()], [at("a.md")], "the journal put back works");
});

test("a journal of a newer server is refused", () => {
  const subject = vaultOnDisk();
  subject.store.close();
  const file = path.join(subject.directory, "db", "obsidockd.sqlite");
  const database = JournalDatabase.open(file, (write) => {
    write.run("PRAGMA user_version = 99");
  });
  database.close();
  assert.throws(() => openOnDisk(workspace, subject.directory), /newer version/);
});

test("the finding ID is the one the core derives", () => {
  for (const hash of [sha256ContentHash(text("x")), null]) {
    const args = [VAULT, at("notes/é.md"), "genuine-edit", hash, 3] as const;
    assert.equal(deriveFindingId(...args), coreFindingId(...args));
  }
});
