/** Backup while the store is written to, the check of a backup, and the restore (spec 003, section 4). */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { type ContentHash, sha256, toByteSize, toChunkIndex } from "@obsidockd/protocol";
import type { Revision } from "@obsidockd/server-core";
import {
  BACKUP_LIST,
  type BackupList,
  type BackupReport,
  createBackup,
  DataSafetyRefusal,
  PARTIAL,
} from "#src/backup.js";
import { breathe, filesBelow, readMeasured } from "#src/checked-copy.js";
import { RESTORE_MARK } from "#src/data-folder.js";
import { Connection } from "#src/database.js";
import { blobName } from "#src/names.js";
import { restoreBackup, verifyBackup } from "#src/restore.js";
import type { SqliteServerStore } from "#src/store.js";
import { openOnDisk, type Subject, Workspace } from "./support/kit-subject.js";
import { SeededRandom } from "./support/random.js";
import {
  at,
  commitFile,
  DEVICE,
  EPOCH,
  headOf,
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

const FORMS = ["folder", "archive"] as const;
const named = (form: (typeof FORMS)[number]): string =>
  `${workspace.directory()}-backup${form === "archive" ? ".tar" : ""}`;

/** The live files and the hash of each. */
function filesOf(store: SqliteServerStore): Record<string, string> {
  return Object.fromEntries(
    [...liveFiles(store)].map(([name, revision]) => [name, revision.contentHash]),
  );
}

function move(store: SqliteServerStore, file: Revision, to: string): void {
  const moved = transactionFor(
    store,
    [{ before: file, to: at(to), hash: file.contentHash, size: file.size }],
    nextOperation(),
  );
  assert.equal(typeof store.commit(moved), "object", "the move is committed");
}

/** A store with edits, a move, a delete and a binary file, all in its plain files too. */
function filled(): Subject {
  const subject = openOnDisk(workspace);
  const { store } = subject;
  openVault(store);
  const first = commitFile(store, "welcome.md", text("# Welcome\n"));
  commitFile(store, "welcome.md", text("# Welcome\n\nMore.\n"), first);
  move(store, commitFile(store, "plan.md", text("the plan\n")), "projects/plan.md");
  commitFile(store, "pixel.png", Uint8Array.from([0x89, 0x50, 0, 0xff, 0, 0x0a, 0x0d]));
  const draft = commitFile(store, "draft.md", text("deleted later\n"));
  commitFile(store, "draft.md", null, draft);
  settle(store);
  return subject;
}

function plainFile(directory: string, name: string): Buffer | null {
  const file = path.join(directory, "vaults", VAULT, ...name.split("/"));
  return existsSync(file) ? readFileSync(file) : null;
}

/** A restored folder opens, and holds exactly these files, in the journal and as plain files. */
function assertRestored(directory: string, head: string, files: Record<string, string>): void {
  const { store } = openOnDisk(workspace, directory);
  assert.equal(String(headOf(store)), head, "the head of the moment that was backed up");
  assert.deepEqual(filesOf(store), files, "the files of that moment");
  assert.deepEqual(store.checkContent(VAULT), [], "every content is there and whole");
  settle(store);
  assert.deepEqual(store.scanDisk(VAULT), [], "the plain files are as the journal says");
  for (const [name, hash] of Object.entries(files)) {
    const bytes = plainFile(directory, name);
    assert.ok(bytes !== null, `the plain file ${name}`);
    assert.equal(`sha256:${Buffer.from(sha256(bytes)).toString("hex")}`, hash, name);
  }
  store.close();
}

for (const form of FORMS) {
  test(`a backup (${form}) made while the store commits is of one moment, and a store starts from its restore`, async () => {
    const { store } = filled();
    const random = new SeededRandom(form === "folder" ? 11 : 12);
    const moments = new Map<string, Record<string, string>>();
    const note = (): void => void moments.set(String(headOf(store)), filesOf(store));
    for (let n = 0; n < 40; n++) commitFile(store, `notes/n${n}.md`, text(`note ${n}\n`.repeat(n)));
    settle(store);
    note();

    // An upload that has one chunk of two when the backup is made.
    const upload = text("half an upload ".repeat(20));
    const hashOf = (bytes: Uint8Array): ContentHash =>
      `sha256:${Buffer.from(sha256(bytes)).toString("hex")}` as ContentHash;
    const key = { vault: VAULT, device: DEVICE, epoch: EPOCH, hash: hashOf(upload) };
    const sizes = { size: toByteSize(upload.length), chunkSize: toByteSize(200) };
    store.openUpload({ ...key, ...sizes });
    const chunk = upload.subarray(0, 200);
    store.putChunk({ ...key, index: toChunkIndex(0), chunkHash: hashOf(chunk), bytes: chunk });

    const writeOnce = (): void => {
      const live = [...liveFiles(store).values()];
      const file = random.pick(live);
      const choice = random.below(6);
      const body = text(`${random.below(1_000_000)} `.repeat(1 + random.below(300)));
      if (choice === 0) commitFile(store, file.path, null, file);
      else if (choice === 1) move(store, file, `moved/${random.below(1_000_000)}.md`);
      else if (choice === 2) commitFile(store, `new/${random.below(1_000_000)}.md`, body);
      else commitFile(store, file.path, body, file);
      // Some changes stay unfinished in the plain files for a while.
      if (random.below(3) > 0) settle(store);
      note();
    };
    let writing = true;
    let written = 0;
    const writer = (async () => {
      while (writing) {
        writeOnce();
        written++;
        await breathe();
      }
    })();

    const target = named(form);
    const report = await createBackup(store, {
      to: target,
      server: "test",
      pagesAtOnce: 4,
      afterJournal: () => {
        for (let n = 0; n < 5; n++) writeOnce();
      },
    });
    writing = false;
    await writer;

    const [vault] = report.vaults;
    assert.ok(vault !== undefined);
    assert.equal(report.form, form);
    assert.ok(written > 5, `the store was written to during the backup (${written} times)`);
    assert.ok(BigInt(vault.head) < headOf(store), "and went on after the moment of the backup");
    assert.deepEqual(report.notCopied, []);
    assert.equal(existsSync(`${target}${PARTIAL}`), false);
    assert.equal(statSync(target).isDirectory(), form === "folder");

    const checked = verifyBackup(target);
    assert.deepEqual(checked.problems, []);
    assert.equal(checked.ok, true);
    assert.equal(checked.list?.vaults[0]?.head, vault.head);

    const restored = workspace.directory();
    const result = restoreBackup({ from: target, to: restored });
    assert.equal(result.replacedInto, null);
    assert.deepEqual(result.notWritten, []);
    const files = moments.get(vault.head);
    assert.ok(files !== undefined, "the backup is of a moment the store was really at");
    assert.equal(vault.files, Object.keys(files).length);

    // The unfinished upload begins again: its pieces were not backed up.
    const again = openOnDisk(workspace, restored).store;
    const status = again.openUpload({ ...key, ...sizes });
    assert.deepEqual([status.state, status.receivedChunks], ["open", []]);
    again.close();
    assertRestored(restored, vault.head, files);
    store.close();
  });
}

test("changes that had not reached the plain files finish after a restore, with no finding", async () => {
  const { store, directory } = filled();
  const welcome = liveFiles(store).get(at("welcome.md")) as Revision;
  const plan = liveFiles(store).get(at("projects/plan.md")) as Revision;
  // An edit, a move with another file made where it was, and a delete: none is in the plain files.
  commitFile(store, "welcome.md", text("# Welcome\n\nThe newest text.\n"), welcome);
  move(store, plan, "archive/plan.md");
  commitFile(store, "projects/plan.md", text("a new plan at the old place\n"));
  const pixel = liveFiles(store).get(at("pixel.png")) as Revision;
  commitFile(store, "pixel.png", null, pixel);
  const pending = store.readPending(VAULT).length;
  assert.equal(pending, 4);
  const head = String(headOf(store));
  const files = filesOf(store);
  const old = plainFile(directory, "welcome.md");

  const target = named("folder");
  await createBackup(store, { to: target, server: "test" });
  store.close();
  const restored = workspace.directory();
  const result = restoreBackup({ from: target, to: restored });
  assert.equal(result.notes, 3, "the plain files as they were last written");
  assert.deepEqual(plainFile(restored, "welcome.md"), old, "the plain file of before the edit");
  assert.ok(plainFile(restored, "pixel.png") !== null, "the file whose delete was waiting");
  assert.equal(plainFile(restored, "archive/plan.md"), null);

  const { store: again } = openOnDisk(workspace, restored);
  assert.equal(again.readPending(VAULT).length, pending, "the same changes wait");
  assert.deepEqual(again.scanDisk(VAULT), [], "and nothing on the disk surprises the server");
  again.close();
  assertRestored(restored, head, files);
  assert.equal(plainFile(restored, "pixel.png"), null);
});

/** A whole backup of a filled store, and its list. */
async function backedUp(form: (typeof FORMS)[number]): Promise<{
  target: string;
  list: BackupList;
  report: BackupReport;
  store: SqliteServerStore;
}> {
  const { store } = filled();
  const target = named(form);
  const report = await createBackup(store, { to: target, server: "test" });
  const list = verifyBackup(target).list as BackupList;
  return { target, list, report, store };
}

function flipByte(file: string, at: number): void {
  const bytes = readFileSync(file);
  bytes[at] = (bytes[at] as number) ^ 0x55;
  writeFileSync(file, bytes);
}

function assertRefused(target: string, words: RegExp): void {
  const checked = verifyBackup(target);
  assert.equal(checked.ok, false, "the check says the backup is not whole");
  assert.match(checked.problems.join("\n"), words);
  const to = workspace.directory();
  assert.throws(
    () => restoreBackup({ from: target, to }),
    (error: unknown) =>
      error instanceof DataSafetyRefusal &&
      error.refusal === "damaged" &&
      /nothing was restored and nothing was changed/.test(error.message) &&
      words.test(error.details.join("\n")),
  );
  assert.equal(existsSync(to), false, "a damaged backup is refused before anything is written");
}

test("a damaged backup in a folder is detected by the check and refused by the restore", async (t) => {
  const damages: Record<string, [(target: string, list: BackupList) => void, RegExp]> = {
    "one changed byte in a content": [
      (target, list) => {
        const content = list.files.find((file) => file.name.startsWith("blobs/") && file.size > 0);
        flipByte(path.join(target, ...(content?.name ?? "").split("/")), 0);
      },
      /blobs\/.* is changed: its bytes are not the ones that were backed up/,
    ],
    "a content that is gone": [
      (target, list) => {
        const content = list.files.find((file) => file.name.startsWith("blobs/"));
        rmSync(path.join(target, ...(content?.name ?? "").split("/")));
      },
      /blobs\/.* is missing/,
    ],
    "one changed byte in the journal": [
      (target) => flipByte(path.join(target, "db", "obsidockd.sqlite"), 5000),
      /db\/obsidockd\.sqlite is changed/,
    ],
    "a file that was added": [
      (target) => writeFileSync(path.join(target, "db", "extra.sqlite"), "x"),
      /db\/extra\.sqlite is in the backup and not in its list/,
    ],
    "a list that was changed": [
      (target) => {
        const file = path.join(target, BACKUP_LIST);
        const list = JSON.parse(readFileSync(file, "utf8")) as BackupList;
        const [first, ...rest] = list.files;
        const changed = { ...list, files: [{ ...first, size: (first?.size ?? 0) + 1 }, ...rest] };
        writeFileSync(file, JSON.stringify(changed));
      },
      /is changed: its bytes are not the ones that were backed up/,
    ],
    "a list that cannot be read": [
      (target) => truncateSync(path.join(target, BACKUP_LIST), 100),
      /obsidockd-backup\.json cannot be read: it is damaged/,
    ],
    "no list": [
      (target) => rmSync(path.join(target, BACKUP_LIST)),
      /obsidockd-backup\.json is missing, so this is not a finished backup/,
    ],
  };
  for (const [name, [damage, words]] of Object.entries(damages)) {
    await t.test(name, async () => {
      const { target, list, store } = await backedUp("folder");
      store.close();
      damage(target, list);
      assertRefused(target, words);
    });
  }
});

test("a damaged backup in one file is detected by the check and refused by the restore", async (t) => {
  const damages: Record<string, [(target: string) => void, RegExp]> = {
    "cut off before its end": [
      (target) => truncateSync(target, Math.floor(statSync(target).size / 2)),
      /the archive is damaged: the archive is cut off/,
    ],
    "cut off at the end of a file in it": [
      (target) => truncateSync(target, statSync(target).size - 1024),
      /the archive is damaged: the archive is cut off/,
    ],
    "one changed byte in what it holds": [
      (target) => flipByte(target, 512 + 3000),
      /is changed: its bytes are not the ones that were backed up/,
    ],
    "one changed byte in a name": [
      (target) => flipByte(target, 2),
      /the archive is damaged: a part of the archive is changed/,
    ],
  };
  for (const [name, [damage, words]] of Object.entries(damages)) {
    await t.test(name, async () => {
      const { target, store } = await backedUp("archive");
      store.close();
      damage(target);
      assertRefused(target, words);
    });
  }
});

test("a restore never writes over data: it refuses, or with replace it moves what is there aside", async () => {
  const { target, report, store } = await backedUp("folder");
  const head = report.vaults[0]?.head as string;
  const files = filesOf(store);
  // The store goes on after the backup, and its folder is the one restored over.
  commitFile(store, "after.md", text("written after the backup\n"));
  settle(store);
  const directory = store.directory;
  const journal = path.join(directory, "db", "obsidockd.sqlite");

  assert.throws(
    () => restoreBackup({ from: target, to: directory, replace: true }),
    (error: unknown) => error instanceof DataSafetyRefusal && error.refusal === "target-in-use",
    "a folder a server runs on is refused, with replace too",
  );
  store.close();
  const before = readMeasured(journal).sha256;
  assert.throws(
    () => restoreBackup({ from: target, to: directory }),
    (error: unknown) =>
      error instanceof DataSafetyRefusal &&
      error.refusal === "target-not-empty" &&
      /add --replace/.test(error.message),
  );
  assert.equal(readMeasured(journal).sha256, before, "refused means untouched");

  const result = restoreBackup({ from: target, to: directory, replace: true, nowMs: () => 0 });
  assert.equal(result.replacedInto, path.join(directory, "replaced-1970-01-01T00-00-00Z"));
  const aside = result.replacedInto as string;
  assert.deepEqual(readdirSync(aside).sort(), ["blobs", "db", "vaults"]);
  assert.ok(existsSync(path.join(aside, "vaults", VAULT, "after.md")), "nothing was deleted");
  assert.equal(readMeasured(path.join(aside, "db", "obsidockd.sqlite")).sha256, before);
  assert.equal(existsSync(path.join(directory, RESTORE_MARK)), false);
  assertRestored(directory, head, files);

  const other = workspace.directory();
  mkdirSync(other, { recursive: true });
  writeFileSync(path.join(other, "holiday.jpg"), "not a data folder");
  for (const replace of [false, true]) {
    assert.throws(
      () => restoreBackup({ from: target, to: other, replace }),
      (error: unknown) =>
        error instanceof DataSafetyRefusal && error.refusal === "target-not-a-data-folder",
    );
  }
  assert.deepEqual(readdirSync(other), ["holiday.jpg"]);

  // A folder that holds only what is no data counts as empty.
  const fresh = workspace.directory();
  mkdirSync(path.join(fresh, "backups"), { recursive: true });
  restoreBackup({ from: target, to: fresh });
  assertRestored(fresh, head, files);
});

test("a restore that was interrupted leaves a folder no server starts from, and runs again", async () => {
  const { target, report, store } = await backedUp("archive");
  const files = filesOf(store);
  store.close();
  const to = workspace.directory();
  restoreBackup({ from: target, to });
  // As a restore leaves it when the process dies in the middle.
  writeFileSync(path.join(to, RESTORE_MARK), "begun");
  rmSync(path.join(to, "blobs"), { recursive: true });
  assert.throws(() => openOnDisk(workspace, to), /a restore into this folder did not finish/);
  assert.throws(
    () => restoreBackup({ from: target, to }),
    (error: unknown) => error instanceof DataSafetyRefusal && error.refusal === "target-not-empty",
  );
  restoreBackup({ from: target, to, replace: true });
  assertRestored(to, report.vaults[0]?.head as string, files);
});

test("a backup made by a newer server is refused with its versions named", async () => {
  const { target, store } = await backedUp("folder");
  store.close();
  // As a newer server would have written it: the journal, and the list that describes it.
  const journal = path.join(target, "db", "obsidockd.sqlite");
  const connection = new Connection(journal);
  connection.exec("PRAGMA user_version = 99");
  connection.close();
  const file = path.join(target, BACKUP_LIST);
  const list = JSON.parse(readFileSync(file, "utf8")) as BackupList;
  const changed: BackupList = {
    ...list,
    server: "9.0.0",
    databases: list.databases.map((one) =>
      one.name === "journal" ? { ...one, version: 99 } : one,
    ),
    files: list.files.map((one) =>
      one.name === "db/obsidockd.sqlite" ? { ...one, ...readMeasured(journal) } : one,
    ),
  };
  writeFileSync(file, JSON.stringify(changed));
  assert.equal(verifyBackup(target).ok, true, "it is whole");
  const to = workspace.directory();
  assert.throws(
    () => restoreBackup({ from: target, to }),
    (error: unknown) =>
      error instanceof DataSafetyRefusal &&
      error.refusal === "newer-backup" &&
      /made by a newer server \(9\.0\.0\)/.test(error.message) &&
      /db\/obsidockd\.sqlite has version 99, and this server knows version \d+/.test(
        error.details.join("\n"),
      ),
  );
  assert.equal(existsSync(to), false);
});

test("a backup never writes over anything, and leaves nothing half made", async () => {
  const { store } = filled();
  const target = named("folder");
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, "mine.txt"), "something else");
  const refused = (to: string, refusal: string): Promise<void> =>
    assert.rejects(
      createBackup(store, { to, server: "test" }),
      (error: unknown) => error instanceof DataSafetyRefusal && error.refusal === refusal,
    );
  await refused(target, "target-taken");
  assert.deepEqual(readdirSync(target), ["mine.txt"]);
  await refused(path.join(store.directory, "blobs", "backup"), "target-inside-data");
  await refused(path.join(store.directory, "db", "backup.tar"), "target-inside-data");

  // Two at once: the second is refused, the first is whole.
  const first = named("archive");
  const running = createBackup(store, { to: first, server: "test" });
  await refused(named("folder"), "backup-running");
  await running;
  assert.equal(verifyBackup(first).ok, true);

  // One that cannot even begin, because nothing can be made at its place, blocks no later one.
  const noFolder = path.join(target, "mine.txt", "inside", "backup.tar");
  await assert.rejects(
    createBackup(store, { to: noFolder, server: "test" }),
    /ENOTDIR|EEXIST|ENOENT/,
  );
  const afterFailure = named("archive");
  await createBackup(store, { to: afterFailure, server: "test" });
  assert.equal(
    verifyBackup(afterFailure).ok,
    true,
    "the next backup is made, not refused as a second",
  );

  // One that fails in the middle leaves neither a backup nor a part of one.
  const failing = named("folder");
  await assert.rejects(
    createBackup(store, {
      to: failing,
      server: "test",
      afterJournal: () => {
        throw new Error("the disk is full");
      },
    }),
    /the disk is full/,
  );
  const left = readdirSync(path.dirname(failing)).filter((name) =>
    name.startsWith(path.basename(failing)),
  );
  assert.deepEqual(left, []);

  // What an earlier, killed backup left under the unfinished name does not stand in the way.
  const again = named("folder");
  mkdirSync(`${again}${PARTIAL}`, { recursive: true });
  writeFileSync(path.join(`${again}${PARTIAL}`, "half"), "x");
  await createBackup(store, { to: again, server: "test" });
  assert.equal(verifyBackup(again).ok, true);
  assert.equal(existsSync(`${again}${PARTIAL}`), false);
  assert.equal(verifyBackup(`${again}${PARTIAL}`).ok, false);

  // Inside the data folder, beside its areas, is allowed: a volume has no other place.
  const inside = path.join(store.directory, "backups", "one.tar");
  await createBackup(store, { to: inside, server: "test" });
  assert.equal(verifyBackup(inside).ok, true);
  store.close();
});

test("no content is removed while a backup runs, and removal goes on after it", async () => {
  const { store } = filled();
  const loose = text("content no version uses\n");
  const hash = `sha256:${Buffer.from(sha256(loose)).toString("hex")}` as ContentHash;
  store.storeContent({
    vault: VAULT,
    hash,
    size: toByteSize(loose.length),
    source: { kind: "bytes", bytes: loose },
  });
  const target = named("folder");
  let during: boolean | null = null;
  const report = await createBackup(store, {
    to: target,
    server: "test",
    afterJournal: () => {
      during = store.retention.releaseContent(VAULT, hash);
      assert.deepEqual(store.sweepUploads(), { sessions: 0, contents: 0 });
    },
  });
  assert.equal(during, false, "the content the copied journal names stays for the copy");
  assert.equal(verifyBackup(target).ok, true);
  assert.ok(existsSync(path.join(target, ...blobName(VAULT, hash).split("/"))));
  assert.deepEqual(report.notCopied, []);
  assert.equal(store.retention.releaseContent(VAULT, hash), true, "afterwards it may go");
  store.close();
});

test("content the server itself lost is named, and the rest is backed up and restored", async () => {
  const { store, directory } = filled();
  const welcome = liveFiles(store).get(at("welcome.md")) as Revision;
  rmSync(path.join(directory, ...blobName(VAULT, welcome.contentHash).split("/")));
  const plan = liveFiles(store).get(at("projects/plan.md")) as Revision;
  flipByte(path.join(directory, ...blobName(VAULT, plan.contentHash).split("/")), 0);
  const target = named("archive");
  const report = await createBackup(store, { to: target, server: "test" });
  assert.deepEqual(report.notCopied.map((lost) => [lost.damage, lost.paths]).sort(), [
    ["corrupt", ["plan.md", "projects/plan.md"]],
    ["missing", ["welcome.md"]],
  ]);
  store.close();
  const checked = verifyBackup(target);
  assert.deepEqual(checked.problems, [], "the backup is whole: it lists what it could not hold");
  const to = workspace.directory();
  const result = restoreBackup({ from: target, to });
  assert.deepEqual(result.notWritten, [
    { vault: VAULT, path: "projects/plan.md", why: "content" },
    { vault: VAULT, path: "welcome.md", why: "content" },
  ]);
  const { store: again } = openOnDisk(workspace, to);
  assert.equal(plainFile(to, "pixel.png")?.length, 7);
  assert.equal(again.checkContent(VAULT).length, 2);
  again.close();
});

test("the files of a backup carry the names they have in the data folder", async () => {
  const { target, list, store } = await backedUp("folder");
  store.close();
  assert.deepEqual(
    filesBelow(target).filter((name) => !name.startsWith("blobs/")),
    ["db/obsidockd.sqlite", BACKUP_LIST],
  );
  assert.deepEqual(
    list.databases.map((one) => one.file),
    ["db/obsidockd.sqlite"],
  );
  assert.equal(list.kind, "obsidockd-backup");
  assert.equal(list.format, 1);
});

test("a backup is checked where the temporary folder has no room for the copies of its databases", async () => {
  const { target, store } = await backedUp("archive");
  store.close();
  const names = ["TMP", "TEMP", "TMPDIR"] as const;
  const before = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = path.join(target, "no-such-folder");
  try {
    // The copies go beside the backup then, and are gone afterwards.
    assert.equal(verifyBackup(target).ok, true);
    const beside = readdirSync(path.dirname(target)).filter((name) => name.includes("check"));
    assert.deepEqual(beside, []);
  } finally {
    for (const [index, name] of names.entries()) {
      if (before[index] === undefined) delete process.env[name];
      else process.env[name] = before[index];
    }
  }
});
