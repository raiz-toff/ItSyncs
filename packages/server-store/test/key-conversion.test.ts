/**
 * The step from the stand-in key rules to the real ones (spec 004, rule 13), on data folders the
 * last server with stand-in keys wrote. A key is found by its path and its file, the new key is
 * written, and no path is ever changed.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { KEY_RULES, pathKey } from "@obsidockd/sync-rules";
import { readDatabaseVersion, SAFETY_AREA } from "#src/data-folder.js";
import { Connection } from "#src/database.js";
import { KeyConversionRefused, renamedMessage } from "#src/key-conversion.js";
import { SCHEMA_VERSION } from "#src/schema.js";
import { type Expected, unpackFixture } from "./support/fixtures.js";
import { openOnDisk, Workspace } from "./support/kit-subject.js";
import {
  at,
  commitFile,
  headOf,
  keysBy,
  liveFiles,
  nextOperation,
  transactionFor,
  VAULT,
} from "./support/writer.js";

const CHILD = fileURLToPath(new URL("./support/update-child.js", import.meta.url));
const PLAIN = "folder-2-plain-names";
const CHANGED = "folder-2-changed-names";
const CLASHING = "folder-2-clashing-names";

const workspace = new Workspace();
after(() => workspace.end());
// What this file commits itself is keyed as the running server keys it.
keysBy(pathKey);

function unpacked(name: string): { directory: string; expected: Required<Expected> } {
  const directory = workspace.directory();
  const expected = unpackFixture(name, directory) as Required<Expected>;
  assert.ok(expected.stored !== undefined && expected.keys !== undefined, "a fixture of keys");
  return { directory, expected };
}

const journalOf = (directory: string): string => path.join(directory, "db", "obsidockd.sqlite");

interface Stored {
  /** Every file: its path, its key, its state and the key of what it is a copy of. */
  readonly files: readonly (readonly [string, string, string, string | null])[];
  /** Every version: its number, its path and its key. */
  readonly revisions: readonly (readonly [string, string, string])[];
  readonly head: string;
  readonly entries: number;
  readonly alerts: readonly Record<string, unknown>[];
  readonly tables: readonly string[];
}

/** What the journal holds of names, read beside any store. */
function storedIn(file: string): Stored {
  const journal = new Connection(file, { readOnly: true });
  try {
    const all = (sql: string): Record<string, unknown>[] =>
      journal.prepare(sql).all() as Record<string, unknown>[];
    return {
      files: all("SELECT path, canonical_key, state, copy_of_key FROM files ORDER BY file").map(
        (row) => [
          String(row.path),
          String(row.canonical_key),
          String(row.state),
          row.copy_of_key === null ? null : String(row.copy_of_key),
        ],
      ),
      revisions: all("SELECT revision, path, canonical_key FROM revisions ORDER BY revision").map(
        (row) => [String(row.revision), String(row.path), String(row.canonical_key)],
      ),
      head: String(all("SELECT head FROM vaults")[0]?.head),
      entries: all("SELECT seq FROM entries").length,
      alerts: all("SELECT record FROM alerts ORDER BY id").map(
        (row) => JSON.parse(String(row.record)) as Record<string, unknown>,
      ),
      tables: all("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").map((row) =>
        String(row.name),
      ),
    };
  } finally {
    journal.close();
  }
}

const pathsOf = (stored: Stored): string[] => [
  ...stored.files.map(([file]) => file),
  ...stored.revisions.map(([revision, file]) => `${revision} ${file}`),
];

/** Every stored key is the key the fixture wrote down for its path. */
function assertKeys(stored: Stored, keys: Readonly<Record<string, string>>, what: string): void {
  for (const [file, key] of stored.files) assert.equal(key, keys[file], `${what}: file ${file}`);
  for (const [, file, key] of stored.revisions) {
    assert.equal(key, keys[file], `${what}: a version at ${file}`);
  }
}

function safetyCopyOf(directory: string): string {
  const area = path.join(directory, SAFETY_AREA);
  const [folder] = readdirSync(area);
  assert.ok(folder !== undefined, "a safety copy was made before the keys were changed");
  return path.join(area, folder, "obsidockd.sqlite");
}

// The fixtures hold admin data of version 2, which the admin records bring forward on their own
// open; these tests are about the journal, so only its safety copies count here.
function journalCopies(store: {
  safetyCopies: readonly { database: string; from: number; to: number; file: string }[];
}) {
  return store.safetyCopies.filter((copy) => copy.database === "journal");
}

test("names whose key stays: not one stored key is written again, and the rules are recorded", () => {
  const { directory, expected } = unpacked(PLAIN);
  const before = storedIn(journalOf(directory));
  assertKeys(before, expected.stored, "as the old server stored them");
  assert.deepEqual(expected.keys, expected.stored, "the fixture holds names whose key stays");

  const { store } = openOnDisk(workspace, directory);
  assert.deepEqual(store.keyRules(), KEY_RULES);
  assert.deepEqual(store.nameClashes(), []);
  assert.deepEqual(
    journalCopies(store).map((copy) => [copy.database, copy.from, copy.to]),
    [["journal", 3, SCHEMA_VERSION]],
  );
  store.close();

  const now = storedIn(journalOf(directory));
  assert.deepEqual(now.files, before.files);
  assert.deepEqual(now.revisions, before.revisions);
  assert.deepEqual([now.head, now.entries, now.alerts], [before.head, before.entries, []]);
  assert.deepEqual(
    now.tables.filter((name) => !before.tables.includes(name)),
    ["key_rules", "name_clashes"],
  );
});

test("names whose key changes get the new key, and every path, version and content stays", () => {
  const { directory, expected } = unpacked(CHANGED);
  const before = storedIn(journalOf(directory));
  assertKeys(before, expected.stored, "as the old server stored them");
  const changing = Object.keys(expected.keys).filter(
    (name) => expected.keys[name] !== expected.stored[name],
  );
  assert.ok(changing.length >= 12, "the fixture holds names whose key changes");

  const { store } = openOnDisk(workspace, directory);
  assert.deepEqual(store.keyRules(), KEY_RULES);
  assert.deepEqual(store.nameClashes(), [], "no two of these names are one name");
  const live = Object.fromEntries(
    [...liveFiles(store)].map(([name, revision]) => [name, revision.contentHash.slice(7)]),
  );
  assert.deepEqual(live, expected.files, "the live files and their contents");
  assert.equal(String(headOf(store)), expected.head, "no entry was added to the journal");
  assert.deepEqual(store.checkContent(VAULT), []);
  store.close();

  const now = storedIn(journalOf(directory));
  assertKeys(now, expected.keys, "after the update");
  assert.deepEqual(pathsOf(now), pathsOf(before), "no path was changed");
  assert.deepEqual(now.alerts, [], "nothing to tell the owner");
  assert.equal(now.entries, before.entries);
  for (const [file, key] of now.files) assert.equal(key, pathKey(file), file);

  // Keys that must never change again, spelled out.
  const keys = new Map(now.files.map(([file, key]) => [file, key]));
  assert.equal(keys.get("Straße.md"), "strasse.md");
  assert.equal(keys.get("emoji/\u2764\ufe0f.md"), "emoji/\u2764.md");
  assert.equal(keys.get("T\u00fcrk\u00e7e/\u0130stanbul.md"), "t\u00fcrk\u00e7e/istanbul.md");
  assert.equal(keys.get("T\u00fcrk\u00e7e/Diyarbak\u0131r.md"), "t\u00fcrk\u00e7e/diyarbakir.md");
  assert.equal(
    keys.get("\u0928\u0947\u092a\u093e\u0932\u0940/\u092a\u0930\u094d\u200d\u092f\u091f\u0928.md"),
    "\u0928\u0947\u092a\u093e\u0932\u0940/\u092a\u0930\u094d\u092f\u091f\u0928.md",
  );
  assert.equal(keys.get("pdf/\ufb01le.md"), "pdf/file.md");
  assert.equal(
    keys.get("gel\u00f6scht/Ma\u00dfe.md"),
    "gel\u00f6scht/masse.md",
    "a deleted file too",
  );

  // A conflict copy names the key of the file it was made of, also where no file ever had the path.
  const copyKeys = new Map(now.files.map(([file, , , copyKey]) => [file, copyKey]));
  const oldCopyKeys = new Map(before.files.map(([file, , , copyKey]) => [file, copyKey]));
  assert.equal(expected.copies.length, 2);
  for (const copy of expected.copies) {
    assert.equal(oldCopyKeys.get(copy.path), copy.storedKey, `the old key of ${copy.path}`);
    assert.equal(copyKeys.get(copy.path), copy.key, `the new key of ${copy.path}`);
  }
  assert.equal(copyKeys.get("Fu\u00df (conflict).md"), "fuss.md");

  // The safety copy holds the keys as they were.
  const copy = storedIn(safetyCopyOf(directory));
  assert.deepEqual(copy.files, before.files);
  assert.deepEqual(copy.revisions, before.revisions);

  const again = openOnDisk(workspace, directory).store;
  assert.deepEqual(journalCopies(again), [], "a converted folder is not converted again");
  again.close();
  assert.deepEqual(storedIn(journalOf(directory)).files, now.files);
});

test("files that became one name: the oldest keeps it, each other waits for its move, and the owner is told of a refused name", () => {
  const { directory, expected } = unpacked(CLASHING);
  const before = storedIn(journalOf(directory));
  assertKeys(before, expected.stored, "as the old server stored them");
  assert.equal(expected.clashes.length, 5);

  const { store } = openOnDisk(workspace, directory);
  const clashes = store.nameClashes();
  assert.deepEqual(
    clashes.map(({ keeps, from, to, state }) => ({ keeps, from, to, state })),
    expected.clashes.map((clash) => ({ ...clash, state: "waiting" })),
  );
  assert.deepEqual(
    clashes.map(({ from, to }) => [from, to]),
    [
      ["STRASSE.md", "STRASSE (same name 2).md"],
      ["b/i.md", "b/i (same name 2).md"],
      ["x/fin.md", "x/fin (same name 3).md"],
      ["x/f\u200bin.md", "x/f\u200bin (same name 4).md"],
      ["emoji/\u2764\ufe0f.md", "emoji/\u2764\ufe0f (same name 2).md"],
    ],
    "the older file keeps its name, and a taken name is passed over",
  );
  const live = liveFiles(store);
  for (const clash of clashes) {
    assert.equal(
      live.get(clash.from)?.fileId,
      clash.file,
      "the clash names the file by its number",
    );
    assert.equal(live.get(clash.from)?.revisionId, clash.latest);
    assert.equal(pathKey(clash.from), pathKey(clash.keeps));
  }
  assert.deepEqual(
    Object.fromEntries([...live].map(([name, revision]) => [name, revision.contentHash.slice(7)])),
    expected.files,
    "no file was moved, merged or dropped by the update itself",
  );
  assert.equal(String(headOf(store)), expected.head);

  // The name no vault takes stays stored, and the owner is told which one and why.
  const told = store.records.alerts();
  assert.equal(told.length, 1);
  const [refused] = expected.refused;
  assert.deepEqual(
    { ...told[0]?.alert, message: undefined },
    { kind: "name-refused", vault: VAULT, ...refused, message: undefined },
  );
  assert.match(String((told[0]?.alert as { message?: string })?.message), /kept on the server/);
  assert.ok(live.has(at("hidden/\u200b")), "the refused name is still a file of the vault");

  // The running server makes the move as an ordinary change. Here the test makes it.
  const [first, second, third] = clashes;
  assert.ok(first !== undefined && second !== undefined && third !== undefined);
  const mover = live.get(first.from);
  assert.ok(mover !== undefined);
  const moved = transactionFor(
    store,
    [{ before: mover, to: first.to, hash: mover.contentHash, size: mover.size }],
    nextOperation(),
  );
  assert.equal(typeof store.commit(moved), "object");
  assert.equal(store.nameClashes()[0]?.state, "moved");
  store.endNameClash(first, {
    kind: "same-name-renamed",
    vault: VAULT,
    kept: first.keeps,
    from: first.from,
    to: first.to,
    message: renamedMessage(VAULT, first.keeps, first.from, first.to),
  });
  const renamed = store.records.alerts().at(-1)?.alert as { kind: string; message: string };
  assert.equal(renamed.kind, "same-name-renamed");
  assert.match(renamed.message, /"Straße.md" and "STRASSE.md"/, "the alert names both files");
  assert.match(renamed.message, /"STRASSE \(same name 2\).md"/);
  assert.match(renamed.message, /Nothing was lost/);

  // A file that was deleted meanwhile has nothing left to move.
  const second_ = live.get(second.from);
  assert.ok(second_ !== undefined);
  commitFile(store, second.from, null, second_);
  assert.equal(store.nameClashes().find((one) => one.file === second.file)?.state, "gone");
  store.endNameClash(second, null);
  assert.deepEqual(
    store.nameClashes().map((clash) => [clash.from, clash.state]),
    expected.clashes.slice(2).map((clash) => [clash.from, "waiting"]),
  );
  store.close();

  const now = storedIn(journalOf(directory));
  for (const [file, key] of now.files) assert.equal(key, pathKey(file), file);
  for (const [, file, key] of now.revisions) assert.equal(key, pathKey(file), file);

  // What waits is still there after a stop.
  const again = openOnDisk(workspace, directory).store;
  assert.equal(again.nameClashes().length, 3);
  assert.deepEqual(journalCopies(again), []);
  again.close();
});

for (const fixture of [CHANGED, CLASHING]) {
  for (const moment of ["copy-started", "copy-made", "step-done"]) {
    test(`${fixture}: a server killed inside the update (${moment}) leaves every key as it was, and the next start converts them all`, () => {
      const { directory, expected } = unpacked(fixture);
      const before = storedIn(journalOf(directory));
      const child = spawnSync(process.execPath, [CHILD, directory, moment], {
        encoding: "utf8",
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
      });
      assert.notEqual(child.status, 0, child.stderr);
      assert.doesNotMatch(child.stdout, /opened/, "the child was killed inside the update");
      assert.equal(
        readDatabaseVersion(journalOf(directory)),
        3,
        "the journal is at its old version",
      );
      const killed = storedIn(journalOf(directory));
      assert.deepEqual(
        killed,
        before,
        "not one key, alert or table of the half-made update is there",
      );

      const { store } = openOnDisk(workspace, directory);
      assert.equal(store.safetyCopies.filter((copy) => copy.database === "journal").length, 1);
      assert.deepEqual(store.keyRules(), KEY_RULES);
      assert.equal(store.nameClashes().length, expected.clashes.length);
      assert.equal(store.records.alerts().length, expected.refused.length, "told once, not twice");
      const live = Object.fromEntries(
        [...liveFiles(store)].map(([name, revision]) => [name, revision.contentHash.slice(7)]),
      );
      assert.deepEqual(live, expected.files);
      store.close();
      const now = storedIn(journalOf(directory));
      assertKeys(now, expected.keys, "after the second start");
      assert.deepEqual(pathsOf(now), pathsOf(before));
    });
  }
}

/** Gives two files of a journal of version 3 other paths, as an old server could have stored them. */
function rename(directory: string, changes: readonly (readonly [string, string, string])[]): void {
  const journal = new Connection(journalOf(directory));
  for (const [from, to, key] of changes) {
    for (const table of ["files", "revisions"]) {
      journal
        .prepare(`UPDATE ${table} SET path = ?, canonical_key = ? WHERE path = ?`)
        .run(to, key, from);
    }
  }
  journal.close();
}

function assertRefused(directory: string, words: RegExp): void {
  const before = storedIn(journalOf(directory));
  assert.throws(
    () => openOnDisk(workspace, directory),
    (error: unknown) => {
      assert.ok(error instanceof KeyConversionRefused, String(error));
      assert.match(error.message, words);
      assert.match(error.message, /rename one of the two on any device/);
      return true;
    },
  );
  assert.equal(readDatabaseVersion(journalOf(directory)), 3);
  assert.deepEqual(storedIn(journalOf(directory)), before, "nothing was changed");
  assert.ok(existsSync(safetyCopyOf(directory)), "the copy made before the try stays");
}

test("a file that would share its name with a folder stops the update, which changes nothing and names both", () => {
  const { directory } = unpacked(PLAIN);
  rename(directory, [
    ["welcome.md", "Straße", "straße"],
    ["Notes/Plan.md", "STRASSE/Plan.md", "strasse/plan.md"],
  ]);
  assertRefused(
    directory,
    /the file "Straße" has the same name as the folder that holds "STRASSE\/Plan.md"/,
  );
});

test("a clash whose second file is too long to rename stops the update, which changes nothing and names both", () => {
  const { directory } = unpacked(PLAIN);
  const long = "ß".repeat(120);
  rename(directory, [
    ["welcome.md", `${long}.md`, `${long}.md`],
    ["Notes/Plan.md", `${"SS".repeat(120)}.md`, `${"ss".repeat(120)}.md`],
  ]);
  assertRefused(
    directory,
    /now count as one name, and no new name could be made for the second \(name-too-long\)/,
  );
});

test("a new data folder is keyed by the real rules from its first file on", () => {
  const { store, directory } = openOnDisk(workspace);
  assert.deepEqual(store.keyRules(), KEY_RULES);
  assert.deepEqual(store.nameClashes(), []);
  assert.deepEqual(store.safetyCopies, []);
  store.close();
  assert.equal(readDatabaseVersion(journalOf(directory)), SCHEMA_VERSION);
});
