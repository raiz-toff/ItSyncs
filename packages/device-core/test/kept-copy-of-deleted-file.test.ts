/**
 * Owner ruling of 2026-12-01 (FR-045, data-model KeptCopy; user-choices seed 110). A pulled move took F1 into
 * archive/, which the device excludes, and the file was then deleted on the server. The device's own
 * untouched copy stays. When the rules included archive/ again it was sent as a new file, which
 * brought a deleted file back; it is not sent, and the user is told. An edit or the user's choice sends it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresentedEntry } from "@obsidockd/protocol";
import { ReconcileServer, served } from "./cold-start-harness.js";
import {
  C1,
  C2,
  C9,
  entry,
  F1,
  hashOf,
  page,
  path,
  pos,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const ARCHIVE_A = path("archive/a.md");

function deliver(rig: Rig, start: number, at: number, entries: PresentedEntry[]): void {
  if (rig.state.awaiting?.kind !== "pull") rig.input({ kind: "timer", purpose: "periodic-pull" });
  const ends = { start: pos(start), end: pos(at), head: pos(at) };
  rig.input({ kind: "response", response: page(rig.counter(), entries, ends) });
}

function setRules(rig: Rig, folders: string[]): void {
  rig.capabilities.setRules({ excludedFolders: folders.map(path) });
  rig.input({ kind: "selective-sync-changed" });
  rig.deliverEvents();
  rig.answerPulls(pos(103));
}

/** F1 is moved into archive/ (entry 101) and deleted on the server (entry 103). */
function deleted(whileExcluded: (rig: Rig) => void = () => {}): Rig {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [path("archive")] } } });
  rig.respondTransfer = serveContents(new Map([["R101", C1]]), {
    revision: rev("R101"),
    path: ARCHIVE_A,
    content: C1,
  });
  rig.boot();
  const move = entry({
    seq: 101,
    file: F1,
    path: ARCHIVE_A,
    content: C1,
    kind: "move",
    changes: ["path"],
  });
  deliver(rig, 100, 101, [move]);
  rig.answerPulls(pos(101));
  assert.equal(rig.read(ARCHIVE_A), C1);
  const gone = entry({
    seq: 103,
    file: F1,
    path: ARCHIVE_A,
    kind: "delete",
    changes: [],
    state: "deleted",
  });
  deliver(rig, 101, 103, [gone]);
  rig.answerPulls(pos(103));
  whileExcluded(rig);
  rig.deliverEvents();
  return rig;
}

const sent = (rig: Rig): string[] => rig.queue().map((q) => `${q.kind} ${q.contentHash}`);

test("user-choices seed 110: the untouched copy is not sent when the folder is included, and the user is told", () => {
  const rig = deleted();
  setRules(rig, []);
  assert.deepEqual(sent(rig), []);
  assert.equal(rig.read(ARCHIVE_A), C1);
  assert.equal(rig.notices.filter((code) => code === "kept-copy").length, 1);
  const told = rig.snapshot().state.keptCopies;
  assert.deepEqual(told, [{ file: F1, path: ARCHIVE_A, contentHash: hashOf(C1), told: true }]);
});

test("it is not sent after a restart either, and the user is told once", () => {
  const rig = deleted();
  setRules(rig, []);
  rig.crash();
  rig.boot();
  rig.answerPulls(pos(103));
  assert.deepEqual(sent(rig), []);
  assert.equal(rig.notices.filter((code) => code === "kept-copy").length, 1);
});

test("an edit of it sends it, and so does the user's choice", () => {
  const edited = deleted();
  setRules(edited, []);
  edited.vault.userSave(ARCHIVE_A, text(C9));
  edited.deliverEvents();
  assert.deepEqual(sent(edited), [`create ${hashOf(C9)}`]);
  assert.equal(edited.snapshot().state.keptCopies, undefined);
  const chosen = deleted();
  setRules(chosen, []);
  chosen.input({
    kind: "user-choice",
    choice: { item: "kept-copy", path: ARCHIVE_A, choice: "send" },
  });
  assert.deepEqual(sent(chosen), [`create ${hashOf(C1)}`]);
  chosen.input({
    kind: "user-choice",
    choice: { item: "kept-copy", path: ARCHIVE_A, choice: "keep" },
  });
  assert.deepEqual(sent(chosen), [`create ${hashOf(C1)}`]);
});

test("a reconcile does not offer it", () => {
  const rig = deleted();
  setRules(rig, []);
  const server = new ReconcileServer();
  server.files = [served("F2", "todo.md", C2)];
  rig.store.commit({ state: { ...rig.snapshot().state, epoch: null } });
  rig.crash();
  rig.boot();
  assert.equal(rig.state.phase.kind, "cold-start");
  server.drive(rig, () => rig.state.phase.kind !== "cold-start");
  rig.run();
  assert.equal(server.offers.length, 0);
  assert.equal(rig.read(ARCHIVE_A), C1);
  assert.deepEqual(sent(rig), []);
});

test("near miss: what the user saved there under the rule is sent", () => {
  const rig = deleted((r) => r.vault.userSave(ARCHIVE_A, text(C9)));
  setRules(rig, []);
  assert.deepEqual(sent(rig), [`create ${hashOf(C9)}`]);
});

test("near miss: what the user put there after deleting or moving the copy away is sent", () => {
  const rig = deleted((r) => {
    r.vault.userDelete(ARCHIVE_A);
    r.deliverEvents();
    r.vault.userSave(ARCHIVE_A, text(C1));
  });
  setRules(rig, []);
  assert.deepEqual(sent(rig), [`create ${hashOf(C1)}`]);
});

test("near miss: another file of the user's in the folder is sent", () => {
  const rig = deleted((r) => r.vault.userSave(path("archive/mine.md"), text(C1)));
  setRules(rig, []);
  assert.deepEqual(sent(rig), [`create ${hashOf(C1)}`]);
});

test("near miss: a copy the user moves once the folder is included is sent as the user's", () => {
  const rig = deleted();
  setRules(rig, []);
  rig.vault.userRename(ARCHIVE_A, path("mine.md"));
  rig.deliverEvents();
  assert.deepEqual(sent(rig), [`create ${hashOf(C1)}`]);
});

test("near miss: a file another device puts at the path finds what stands there recorded, nothing overwritten", () => {
  const rig = deleted();
  setRules(rig, []);
  deliver(rig, 103, 104, [
    entry({
      seq: 104,
      file: path("F7") as never,
      path: ARCHIVE_A,
      content: C2,
      kind: "create",
      changes: ["content", "path"],
    }),
  ]);
  rig.answerPulls(pos(104));
  assert.deepEqual(sent(rig), [`create ${hashOf(C1)}`]);
  assert.equal(rig.read(ARCHIVE_A), C1);
});
