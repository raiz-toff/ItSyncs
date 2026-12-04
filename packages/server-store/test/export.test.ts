/** A vault as plain files, with and without its history (spec 003, section 5). */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { toSeq, type VaultId } from "@obsidockd/protocol";
import type { Revision } from "@obsidockd/server-core";
import { DataSafetyRefusal } from "#src/backup.js";
import { filesBelow, readMeasured } from "#src/checked-copy.js";
import { EXPORT_LIST, type ExportedFile, type ExportedVersion, exportVault } from "#src/export.js";
import { blobName } from "#src/names.js";
import type { SqliteServerStore } from "#src/store.js";
import { openOnDisk, Workspace } from "./support/kit-subject.js";
import {
  at,
  commitFile,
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

const PIXEL = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0xfe, 0, 0x0d, 0x0a]);
const NEWEST = "# Welcome\n\nThe newest text, not yet in the plain file.\n";
/** The store's clock stands at 0, so every version carries this time in its name. */
const STAMP = "1970-01-01T00-00-00Z";

/**
 * A vault with edits, a move, a delete, a binary file, a name outside ASCII, a name Windows cannot
 * hold, two names that differ only in case, an edit that has not reached the plain files, and one
 * old version whose content the history no longer keeps.
 */
function vault(): SqliteServerStore {
  const { store } = openOnDisk(workspace);
  openVault(store);
  const first = commitFile(store, "welcome.md", text("# Welcome\n"));
  const second = commitFile(store, "welcome.md", text("# Welcome\n\nMore.\n"), first);
  const plan = commitFile(store, "plan.md", text("the plan\n"));
  const moved = transactionFor(
    store,
    [{ before: plan, to: at("projects/2026/plan.md"), hash: plan.contentHash, size: plan.size }],
    nextOperation(),
  );
  assert.equal(typeof store.commit(moved), "object");
  commitFile(store, "attachments/pixel.png", PIXEL);
  const draft = commitFile(store, "old/draft.md", text("a draft\n"));
  commitFile(store, "old/draft.md", text("a draft, edited\n"), draft);
  commitFile(store, "old/draft.md", null, liveFiles(store).get(at("old/draft.md")) as Revision);
  commitFile(store, "Notizen/Über uns.md", text("Grüße, 你好\n"));
  commitFile(store, "empty.md", new Uint8Array(0));
  settle(store);
  // From here on nothing reaches the plain files: the export reads the journal.
  commitFile(store, "welcome.md", text(NEWEST), second);
  commitFile(store, "odd/what: a name?.md", text("a name Windows cannot hold\n"));
  commitFile(store, "Case.md", text("upper\n"));
  commitFile(store, "case.md", text("lower\n"));
  store.retention.setFloor(VAULT, toSeq(headOf(store)));
  assert.equal(store.retention.releaseContent(VAULT, first.contentHash), true);
  return store;
}

const listOf = (
  to: string,
): { files: ExportedFile[]; versions?: ExportedVersion[]; notExported: unknown[] } =>
  JSON.parse(readFileSync(path.join(to, EXPORT_LIST), "utf8"));

const bytesAt = (to: string, name: string): Buffer =>
  readFileSync(path.join(to, ...name.split("/")));

test("an export holds the vault's current files at their paths with their exact contents", async () => {
  const store = vault();
  const to = workspace.directory();
  const report = await exportVault(store, { vault: VAULT, to });
  const live = liveFiles(store);
  assert.equal(report.files, live.size);
  assert.equal(report.files, 8);
  assert.deepEqual(report.notExported, []);
  assert.deepEqual(
    [report.versions, report.deletedFiles, report.versionsNotKept],
    [null, null, null],
  );
  assert.equal(report.notes, path.join(to, VAULT));
  assert.equal(report.head, String(headOf(store)));

  const list = listOf(to);
  assert.deepEqual(list.files.map((file) => file.path).sort(), [...live.keys()].sort());
  for (const file of list.files) {
    const revision = live.get(at(file.path)) as Revision;
    assert.equal(`sha256:${file.sha256}`, revision.contentHash, file.path);
    assert.equal(readMeasured(path.join(to, ...file.writtenAs.split("/"))).sha256, file.sha256);
    if (!file.renamed) assert.equal(file.writtenAs, `${VAULT}/${file.path}`);
  }
  // Everything in the export is in its list, and nothing else is there.
  assert.deepEqual(
    filesBelow(to).sort(),
    [EXPORT_LIST, ...list.files.map((file) => file.writtenAs)].sort(),
  );
  assert.equal(bytesAt(to, `${VAULT}/welcome.md`).toString("utf8"), NEWEST, "the journal's newest");
  assert.deepEqual([...bytesAt(to, `${VAULT}/attachments/pixel.png`)], [...PIXEL]);
  assert.equal(bytesAt(to, `${VAULT}/projects/2026/plan.md`).toString("utf8"), "the plan\n");
  assert.equal(bytesAt(to, `${VAULT}/Notizen/Über uns.md`).toString("utf8"), "Grüße, 你好\n");
  assert.equal(bytesAt(to, `${VAULT}/empty.md`).length, 0);
  assert.equal(existsSync(path.join(to, VAULT, "plan.md")), false, "a moved file is at one place");
  assert.equal(existsSync(path.join(to, VAULT, "old")), false, "a deleted file is not exported");

  const renamed = list.files.filter((file) => file.renamed);
  assert.equal(report.renamed, renamed.length);
  for (const file of renamed) {
    assert.match(file.writtenAs, new RegExp(`^${VAULT}-names-changed/\\d{4} `));
  }
  if (process.platform === "win32") {
    assert.deepEqual(renamed.map((file) => file.path).sort(), ["case.md", "odd/what: a name?.md"]);
    assert.equal(bytesAt(to, `${VAULT}/Case.md`).toString("utf8"), "upper\n");
    const odd = renamed.find((file) => file.path.startsWith("odd/")) as ExportedFile;
    assert.match(odd.writtenAs, / what_ a name_\.md$/);
    assert.equal(bytesAt(to, odd.writtenAs).toString("utf8"), "a name Windows cannot hold\n");
  }
  if (process.platform === "linux") assert.deepEqual(renamed, []);
  store.close();
});

test("an export with history holds every kept version of every file, deleted files too", async () => {
  const store = vault();
  const to = workspace.directory();
  const report = await exportVault(store, { vault: VAULT, to, history: true });
  assert.equal(report.files, 8);
  assert.equal(report.deletedFiles, 1);
  assert.equal(report.versionsNotKept, 1, "the first welcome.md, which the history gave up");
  assert.deepEqual(report.notExported, []);
  const versions = listOf(to).versions as ExportedVersion[];
  assert.equal(report.versions, versions.length);

  const told = (file: string): [number, string, string][] =>
    versions
      .filter((version) => version.writtenAs.includes(`/${file}/`))
      .map((version) => [version.version, version.path, bytesAt(to, version.writtenAs).toString()]);
  // A file's versions are in one folder, numbered as the server numbered them, oldest first.
  assert.deepEqual(told("kept/welcome.md"), [
    [2, "welcome.md", "# Welcome\n\nMore.\n"],
    [3, "welcome.md", NEWEST],
  ]);
  // The move made no new content, so the file has one version, under the path it had then.
  assert.deepEqual(told("kept/projects/2026/plan.md"), [[1, "plan.md", "the plan\n"]]);
  assert.deepEqual(told("deleted/old/draft.md"), [
    [1, "old/draft.md", "a draft\n"],
    [2, "old/draft.md", "a draft, edited\n"],
  ]);
  const history = `${VAULT}-history`;
  assert.deepEqual(readdirSync(path.join(to, history, "kept", "welcome.md")), [
    `0002 ${STAMP}.md`,
    `0003 ${STAMP}.md`,
  ]);
  assert.deepEqual(readdirSync(path.join(to, history, "kept", "attachments", "pixel.png")), [
    `0001 ${STAMP}.png`,
  ]);
  assert.deepEqual(
    [...bytesAt(to, `${history}/kept/attachments/pixel.png/0001 ${STAMP}.png`)],
    [...PIXEL],
  );
  for (const version of versions) {
    assert.equal(
      readMeasured(path.join(to, ...version.writtenAs.split("/"))).sha256,
      version.sha256,
    );
    assert.equal(version.at, "1970-01-01T00:00:00.000Z");
    assert.equal(version.ofDeletedFile, version.path === "old/draft.md");
  }
  // The notes folder holds the notes and nothing of the history.
  assert.equal(existsSync(path.join(to, VAULT, "old")), false);
  store.close();
});

test("an export never writes over anything, and names the vaults when the name is wrong", async () => {
  const store = vault();
  const taken = workspace.directory();
  mkdirSync(taken, { recursive: true });
  writeFileSync(path.join(taken, "mine.txt"), "mine");
  await assert.rejects(
    exportVault(store, { vault: VAULT, to: taken }),
    (error: unknown) =>
      error instanceof DataSafetyRefusal &&
      error.refusal === "target-taken" &&
      /never writes over anything/.test(error.message),
  );
  assert.deepEqual(readdirSync(taken), ["mine.txt"]);

  const fresh = workspace.directory();
  await assert.rejects(
    exportVault(store, { vault: "holiday", to: fresh }),
    (error: unknown) =>
      error instanceof DataSafetyRefusal &&
      error.refusal === "no-such-vault" &&
      error.message.includes(`Its vaults: ${VAULT}`),
  );
  assert.equal(existsSync(fresh), false, "nothing is made for a vault that is not there");

  // An empty folder that is there is fine.
  mkdirSync(fresh, { recursive: true });
  const report = await exportVault(store, { vault: VAULT, to: fresh });
  assert.equal(report.files, 8);
  store.close();
});

test("a content the server lost is named and never exported as something else", async () => {
  const store = vault();
  const pixel = liveFiles(store).get(at("attachments/pixel.png")) as Revision;
  const plan = liveFiles(store).get(at("projects/2026/plan.md")) as Revision;
  const blob = (revision: Revision): string =>
    path.join(store.directory, ...blobName(VAULT as VaultId, revision.contentHash).split("/"));
  rmSync(blob(pixel));
  writeFileSync(blob(plan), "not the plan");
  const to = workspace.directory();
  const report = await exportVault(store, { vault: VAULT, to, history: true });
  assert.deepEqual(report.notExported, [
    { path: "attachments/pixel.png", version: null, why: "missing" },
    { path: "projects/2026/plan.md", version: null, why: "corrupt" },
    { path: "attachments/pixel.png", version: 1, why: "missing" },
    { path: "plan.md", version: 1, why: "corrupt" },
  ]);
  assert.equal(report.files, 6);
  assert.equal(existsSync(path.join(to, VAULT, "projects", "2026", "plan.md")), false);
  assert.equal(existsSync(path.join(to, VAULT, "attachments", "pixel.png")), false);
  assert.equal(listOf(to).notExported.length, 4);
  store.close();
});

test("an export made while the store commits is of one moment", async () => {
  const store = vault();
  const to = workspace.directory();
  const head = headOf(store);
  const before = Object.fromEntries(
    [...liveFiles(store)].map(([name, file]) => [name, file.contentHash]),
  );
  // The export reads its moment before it first lets anything else run.
  const exporting = exportVault(store, { vault: VAULT, to, history: true });
  let writing = true;
  const writer = (async () => {
    for (let n = 0; writing; n++) {
      commitFile(
        store,
        `later/${n}.md`,
        text(`written during the export ${n}
`),
      );
      const welcome = liveFiles(store).get(at("welcome.md")) as Revision;
      commitFile(
        store,
        "welcome.md",
        text(`edited during the export ${n}
`),
        welcome,
      );
      await new Promise((resolve) => setImmediate(resolve));
    }
  })();
  const report = await exporting;
  writing = false;
  await writer;
  assert.ok(headOf(store) > head, "the store was written to meanwhile");
  assert.equal(report.head, String(head));
  const list = listOf(to);
  assert.deepEqual(
    Object.fromEntries(list.files.map((file) => [file.path, `sha256:${file.sha256}`])),
    before,
  );
  assert.equal(bytesAt(to, `${VAULT}/welcome.md`).toString("utf8"), NEWEST);
  store.close();
});
