/**
 * Makes a fixture of a data folder as this version of the server writes it:
 *
 *   node make-fixture.js <file.tar>               the folder as it is written today
 *   node make-fixture.js <file.tar> --journal-2   the same, with the journal as schema 2 had it
 *   node make-fixture.js <file.tar> --names <set> a folder to try the key rules on (spec 004, rule 13)
 *
 * The folder holds edits, a move, a delete, a binary file, a name outside ASCII, an unfinished
 * upload, one change that has not reached the plain files yet, restore evidence and an admin.
 *
 * With `--names` every path is keyed as the stand-in rules keyed it, and the folder holds one of:
 * `plain` (names whose key is the same under the real rules), `changed` (names whose key is another
 * one: an emoji with a selector, a German sharp s, the Turkish letters i, Nepali text with a joiner,
 * a Greek final sigma, a ligature; among them a deleted file, a moved one, a waiting edit and two
 * conflict copies), `clashing` (files that were several and are one name under the real rules, and
 * a name the real rules refuse).
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type CanonicalKey,
  type ContentHash,
  sha256,
  toByteSize,
  toChunkIndex,
} from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import type { Revision } from "@obsidockd/server-core";
import { keyChange, pathKey, pathProblem, planKeyConversion } from "@obsidockd/sync-rules";
import { AdminRecords } from "#src/admin-records.js";
import { filesBelow, readMeasured } from "#src/checked-copy.js";
import { DATA_DATABASES } from "#src/data-folder.js";
import { Connection } from "#src/database.js";
import { FileEvidence } from "#src/evidence.js";
import { SqliteServerStore } from "#src/store.js";
import { TarWriter } from "#src/tar.js";
import { EXPECTED, type Expected } from "./fixtures.js";
import {
  at,
  commitFile,
  DEVICE,
  EPOCH,
  headOf,
  keysBy,
  liveFiles,
  nextOperation,
  openVault,
  putContent,
  settle,
  text,
  transactionFor,
  VAULT,
} from "./writer.js";

const [target, flag, names] = process.argv.slice(2);
if (target === undefined) throw new Error("name the archive to write");
const NAME_SETS = ["plain", "changed", "clashing"];
if (flag === "--names" && !NAME_SETS.includes(names ?? "")) {
  throw new Error(`--names takes one of: ${NAME_SETS.join(", ")}`);
}
const AT_MS = Date.UTC(2026, 11, 2, 12, 0, 0);

const directory = mkdtempSync(path.join(tmpdir(), "itsyncs-fixture-"));
const store = SqliteServerStore.open({
  directory,
  paths: new ScriptedPathPolicy(),
  nowMs: () => AT_MS,
  diskSpace: () => ({ free: 2 ** 40, total: 2 ** 41 }),
});
openVault(store);

/** What a folder made with `--names` says of its keys, beside the usual. */
let keyFacts: Partial<Expected> = {};
let deleted = ["old/draft.md"];

if (flag === "--names") {
  keysBy((path) => keyChange(path).before);
  ({ keyFacts, deleted } = writeNames(names as string));
} else {
  writeUsual();
}

function writeUsual(): void {
  const welcome = commitFile(store, "welcome.md", text("# Welcome\n"));
  const welcomeTwo = commitFile(
    store,
    "welcome.md",
    text("# Welcome\n\nA second line.\n"),
    welcome,
  );
  const plan = commitFile(store, "projects/plan.md", text("- [ ] write the plan\n"));
  const moved = transactionFor(
    store,
    [{ before: plan, to: at("projects/2026/plan.md"), hash: plan.contentHash, size: plan.size }],
    nextOperation(),
  );
  if (typeof store.commit(moved) !== "object") throw new Error("the move was refused");
  const pixel = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0xff, 0xfe, 0,
  ]);
  commitFile(store, "attachments/pixel.png", pixel);
  const draft = commitFile(store, "old/draft.md", text("a draft that is deleted later\n"));
  commitFile(store, "old/draft.md", null, draft);
  commitFile(store, "Notizen/Über uns.md", text("Grüße, 你好, привет\n"));
  settle(store);

  // An upload that has one of its two chunks.
  const upload = text("an upload that never finished ".repeat(8));
  const chunkSize = 128;
  const hashOf = (bytes: Uint8Array): ContentHash =>
    `sha256:${Buffer.from(sha256(bytes)).toString("hex")}` as ContentHash;
  const key = { vault: VAULT, device: DEVICE, epoch: EPOCH, hash: hashOf(upload) };
  store.openUpload({ ...key, size: toByteSize(upload.length), chunkSize: toByteSize(chunkSize) });
  const chunk = upload.subarray(0, chunkSize);
  store.putChunk({ ...key, index: toChunkIndex(0), chunkHash: hashOf(chunk), bytes: chunk });

  // The newest edit is in the journal and not yet in the plain file.
  commitFile(store, "welcome.md", text("# Welcome\n\nA second line.\n\nA third.\n"), welcomeTwo);
}

/** A conflict copy: a new file that names the file it was made of, and the key that file had. */
function commitCopy(path: string, words: string, of: Revision, madeAt: string): void {
  const bytes = text(words);
  const hash = putContent(store, bytes);
  const made = transactionFor(
    store,
    [{ before: null, to: at(path), hash, size: bytes.length }],
    nextOperation(),
  );
  const copy = {
    fileId: of.fileId,
    canonicalKey: keyChange(madeAt).before as CanonicalKey,
  };
  const files = (made.files ?? []).map((file) => ({ ...file, conflictCopyOf: copy }));
  if (typeof store.commit({ ...made, files }) !== "object") throw new Error("the copy was refused");
}

function writeNames(set: string): { keyFacts: Partial<Expected>; deleted: string[] } {
  const gone: string[] = [];
  const copies: { path: string; madeAt: string }[] = [];
  /** Paths a file had before a move. */
  const former: string[] = [];
  /** Every note in the order it was made, which is the order a clash is decided in. */
  const order: string[] = [];
  const note = (path: string): Revision => {
    order.push(path);
    return commitFile(store, path, text(`A note at ${path}\n`));
  };
  if (set === "plain") {
    note("welcome.md");
    note("Notes/Plan.md");
    note("Notizen/Ärger.md");
    // The same letter the way a Mac spells it: a plain A and a mark of its own.
    note("Notizen/A\u0308pfel.md");
    note("日本語/メモ.md");
    note("Заметки/Список.md");
    note("नेपाली/योजना.md");
    note("한글/메모.md");
    note("Việt/ghi chú.md");
    note("emoji/😀 plain.md");
    const draft = note("old/Entwurf.md");
    commitFile(store, "old/Entwurf.md", null, draft);
    gone.push("old/Entwurf.md");
    const first = note("Notes/Old Name.md");
    const moved = transactionFor(
      store,
      [{ before: first, to: at("Notes/New Name.md"), hash: first.contentHash, size: first.size }],
      nextOperation(),
    );
    if (typeof store.commit(moved) !== "object") throw new Error("the move was refused");
    former.push("Notes/Old Name.md");
    settle(store);
  } else if (set === "changed") {
    note("welcome.md");
    const street = note("Straße.md");
    note("emoji/❤\ufe0f.md");
    note("emoji/👨\u200d👩\u200d👧.md");
    note("Türkçe/İstanbul.md");
    note("Türkçe/Diyarbakır.md");
    note("नेपाली/पर्\u200dयटन.md");
    note("فارسی/می\u200cخواهم.md");
    note("Ελληνικά/λόγος.md");
    note("pdf/ﬁle.md");
    note("web/pasted\u200bname.md");
    const measures = note("gelöscht/Maße.md");
    commitFile(store, "gelöscht/Maße.md", null, measures);
    gone.push("gelöscht/Maße.md");
    const first = note("Weiß/Gruß.md");
    const moved = transactionFor(
      store,
      [{ before: first, to: at("Weiß/Grüße.md"), hash: first.contentHash, size: first.size }],
      nextOperation(),
    );
    if (typeof store.commit(moved) !== "object") throw new Error("the move was refused");
    former.push("Weiß/Gruß.md");
    // One copy made of the file where it lies, and one made of a path no file ever had.
    commitCopy("Straße (conflict).md", "the other device's street\n", street, "Straße.md");
    copies.push({ path: "Straße (conflict).md", madeAt: "Straße.md" });
    commitCopy("Fuß (conflict).md", "an offer that found the path blocked\n", street, "Fuß.md");
    copies.push({ path: "Fuß (conflict).md", madeAt: "Fuß.md" });
    settle(store);
    // The newest edit is in the journal and not yet in the plain file.
    commitFile(store, "Straße.md", text("A note at Straße.md\n\nA second line.\n"), street);
  } else {
    note("welcome.md");
    // The older file keeps its name in each group.
    note("Straße.md");
    note("STRASSE.md");
    note("b/İ.md");
    note("b/i.md");
    // Three that are one name, and the first free name beside them is taken already.
    note("x/ﬁn.md");
    note("x/fin.md");
    note("x/f\u200bin.md");
    note("x/fin (same name 2).md");
    note("emoji/❤.md");
    note("emoji/❤\ufe0f.md");
    // A name with nothing a reader can see: the real rules refuse it.
    note("hidden/\u200b");
    settle(store);
  }
  const live = [...liveFiles(store).keys()];
  const every = new Set<string>([...live, ...gone, ...former]);
  const stored: Record<string, string> = {};
  const keys: Record<string, string> = {};
  for (const path of [...every].sort()) {
    stored[path] = keyChange(path).before;
    keys[path] = pathKey(path);
  }
  const plan = planKeyConversion(order.filter((path) => live.includes(at(path))));
  return {
    deleted: gone,
    keyFacts: {
      stored,
      keys,
      clashes: plan.clashes.flatMap((clash) =>
        clash.moves.map((move) => ({ keeps: clash.keeps, from: move.from, to: move.to })),
      ),
      refused: live
        .filter((path) => pathProblem(path) !== null)
        .map((path) => ({ path, reason: pathProblem(path)?.reason ?? "" })),
      copies: copies.map(({ path, madeAt }) => ({
        path,
        storedKey: keyChange(madeAt).before,
        key: pathKey(madeAt),
      })),
    },
  };
}

const boot = store.loadBoot();
const evidence = new FileEvidence(directory, store);
evidence.recordServed({
  epoch: boot.meta.currentEpoch,
  vaults: boot.vaults.map(({ vaultId, head, headCheck }) => ({ vault: vaultId, head, headCheck })),
});
evidence.close();
const admin = AdminRecords.open(directory);
const session = { hash: new Uint8Array(32).fill(3), csrf: "fixture", epoch: "fixture" };
admin.createAccount("fixture-password-hash", session, AT_MS, 5);
admin.nameDevice(DEVICE, "The laptop");
admin.close();

const files: Record<string, string> = {};
for (const [name, revision] of liveFiles(store)) {
  files[name] = revision.contentHash.slice("sha256:".length);
}
const entries = store.entryRecords(VAULT);
const pending = store.readPending(VAULT).length;
const head = String(headOf(store));
store.close();

if (flag === "--journal-2") toSchemaTwo(path.join(directory, "db", "obsidockd.sqlite"));
else if (flag !== undefined && flag !== "--names") throw new Error(`unknown word ${flag}`);

const versions: Record<string, number> = {};
for (const database of DATA_DATABASES) {
  const connection = new Connection(path.join(directory, ...database.file.split("/")));
  const row = connection.prepare("PRAGMA user_version").get() as { user_version: number };
  versions[database.name] = Number(row.user_version);
  connection.close();
}
const expected: Expected = {
  vault: VAULT,
  head,
  versions,
  files,
  deleted,
  revisions: entries.reduce((sum, entry) => sum + entry.revisions.length, 0),
  pending,
  device: DEVICE,
  ...keyFacts,
};

const tar = new TarWriter(path.resolve(target), AT_MS);
const kept = filesBelow(directory).filter(
  (name) => !/-(?:wal|shm)$/.test(name) && !name.endsWith("paths.sqlite") && !name.includes("lock"),
);
for (const name of kept) {
  const file = path.join(directory, ...name.split("/"));
  tar.add(name, statSync(file).size, (write) => void readMeasured(file, write));
}
const words = Buffer.from(`${JSON.stringify(expected, null, 1)}\n`, "utf8");
tar.add(EXPECTED, words.length, (write) => write(words));
tar.end();
rmSync(directory, { recursive: true, force: true });
const sum = createHash("sha256").update(words).digest("hex").slice(0, 12);
process.stdout.write(`${target}: ${kept.length} files, journal ${versions.journal}, ${sum}\n`);

/** The journal as schema 2 had it: the tables and indexes that schema 3 changed, as they were. */
function toSchemaTwo(file: string): void {
  const journal = new Connection(file);
  const tables: Record<string, string> = {
    entry_revisions: `(vault TEXT NOT NULL, seq INTEGER NOT NULL, position INTEGER NOT NULL,
      revision TEXT NOT NULL, PRIMARY KEY (vault, seq, position))`,
    positions: `(vault TEXT NOT NULL, seq INTEGER NOT NULL, check_value TEXT NOT NULL,
      PRIMARY KEY (vault, seq))`,
    blobs: `(vault TEXT NOT NULL, hash TEXT NOT NULL, size INTEGER NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY (vault, hash))`,
    uploads: `(vault TEXT NOT NULL, device TEXT NOT NULL, hash TEXT NOT NULL, epoch TEXT NOT NULL,
      complete INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY (vault, device, hash, epoch))`,
  };
  journal.exec("BEGIN");
  for (const index of ["pending_source", "by_source"]) {
    journal.exec(`DROP INDEX plain_changes_${index}`);
  }
  for (const [table, body] of Object.entries(tables)) {
    const columns = journal.prepare(`SELECT name FROM pragma_table_info('${table}')`).all();
    const names = columns.map((column) => column.name).join(", ");
    journal.exec(`ALTER TABLE ${table} RENAME TO ${table}_3`);
    journal.exec(`CREATE TABLE ${table} ${body}`);
    journal.exec(`INSERT INTO ${table} (${names}) SELECT ${names} FROM ${table}_3`);
    journal.exec(`DROP TABLE ${table}_3`);
  }
  for (const index of [
    "entry_revisions_by_revision ON entry_revisions (vault, revision, seq)",
    "uploads_by_hash ON uploads (vault, hash)",
    "uploads_unfinished ON uploads (device) WHERE complete = 0",
    "plain_changes_pending ON plain_changes (vault, seq, ordinal, file) WHERE state = 'pending'",
    "plain_changes_pending_source ON plain_changes (vault, from_path) WHERE state = 'pending'",
    "plain_changes_by_source ON plain_changes (vault, from_path)",
  ]) {
    journal.exec(`CREATE INDEX ${index}`);
  }
  // Schema 2 knew nothing of the key rules.
  for (const table of ["key_rules", "name_clashes"]) journal.exec(`DROP TABLE IF EXISTS ${table}`);
  journal.exec("PRAGMA user_version = 2");
  journal.exec("COMMIT");
  journal.exec("VACUUM");
  journal.close();
}
