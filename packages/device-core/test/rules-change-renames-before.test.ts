/**
 * FR-045, SP-039, data-model 3.10 (seeds 2793 and 1413, mixed, device B): a rename the user made
 * inside the synced set, before excluding the folder it moved the file into, was recorded under
 * the new rules as a move out of the synced set: a delete marked moved out, which the user never
 * asked for. The events received before the change are recorded under the rules held then
 * (`recordReceivedBefore`), but two routes reached the new rules first:
 *
 * - 2793: an event the device made (a file a scan found) stood ahead of the rename. It is recorded
 *   under the new rules, so the rules were read again, and the rename behind it with them.
 * - 1413: the user changed the rules twice before the device read them. The rename came between
 *   the two changes, and the events received after the first change are recorded under the
 *   newest rules, which exclude its target.
 *
 * A waiting rename whose target the rules held at a change keep in the synced set is marked so
 * (`PendingEvent.madeInside`) and is recorded as a move, never as a move out. A rename received
 * after the change, and a move into a folder the held rules already excluded, are still moves out.
 *
 * Seed 1310 (mixed, device B), the mirror: a move out of the synced set received before its folder
 * was included again was recorded under the new rules as a move to a path in that folder.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { B_MD, binding, C2, C3, fileId, hashOf, path, Rig, rev, text } from "./harness.js";

const BUSY = path("notes/busy.md");
const C_MD = path("notes/c.md");
const ARCHIVE_C = path("archive/c.md");
const F2 = fileId("F2");

function receive(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

function busy(rig: Rig): void {
  rig.vault.userSave(BUSY, text(C2));
  receive(rig);
  assert.notEqual(rig.state.job, null, "the device is recording the save");
}

function setRules(rig: Rig, excluded: string[]): void {
  rig.capabilities.setRules({ excludedFolders: excluded.map(path) });
  rig.step({ kind: "selective-sync-changed" });
}

function movesOf(rig: Rig, file: string): string[] {
  return rig
    .queue()
    .flatMap((item) =>
      item.kind === "move" && item.target.kind === "members"
        ? item.target.members.filter((m) => m.target.kind === "file" && m.target.file === file)
        : [],
    )
    .map((m) => m.toPath);
}

function deletes(rig: Rig) {
  return rig
    .queue()
    .filter((item) => item.kind === "delete")
    .map((item) => ({
      file: item.target.kind === "file" ? item.target.file : null,
      movedOut: item.movedOutOfSyncedSet,
    }));
}

function creates(rig: Rig): string[] {
  return rig
    .queue()
    .flatMap((item) =>
      item.kind === "create" && item.target.kind === "path" ? [item.target.path] : [],
    );
}

function synced(excluded: string[] = []): Rig {
  return Rig.synced({ capabilities: { rules: { excludedFolders: excluded.map(path) } } }, [
    binding({ fileId: F2, path: C_MD, base: rev("R7") }),
  ]);
}

test("seed 2793: a move into a folder received before it was excluded stays a move behind a file a scan found, which is recorded under the new rules", () => {
  const rig = synced();
  // A file the user made in archive/ while the device was down: the startup scan finds it, and
  // the event it makes stands ahead of the user's rename.
  rig.vault.seedFile(path("archive/found-by-scan.md"), text(C3));
  const open = rig.boot((effect) => effect.kind === "vault-list");
  assert.equal(open?.kind, "vault-list", "the startup scan is listing the vault");
  rig.vault.userRename(C_MD, ARCHIVE_C);
  receive(rig);
  setRules(rig, ["archive"]);
  rig.run();
  rig.answerPulls();
  rig.run();
  assert.deepEqual(deletes(rig), [], "archive/ was synced when the user moved F2 there");
  assert.deepEqual(movesOf(rig, F2), [ARCHIVE_C], "F2's move is sent as a move");
  assert.deepEqual(creates(rig), [], "the found file is recorded under the new rules: not sent");
});

test("seed 1413: a move made between two changes of the rules, into a folder only the second excludes, stays a move", () => {
  const rig = synced().ready();
  busy(rig);
  setRules(rig, ["daily"]);
  rig.vault.userRename(C_MD, ARCHIVE_C);
  receive(rig);
  setRules(rig, ["archive"]);
  rig.run();
  assert.deepEqual(deletes(rig), [], "archive/ was synced when the user moved F2 there");
  assert.deepEqual(movesOf(rig, F2), [ARCHIVE_C], "F2's move is sent as a move");
});

test("seed 5728: a move made between two changes, into a folder included only between them, stays a move", () => {
  const rig = synced(["archive"]).ready();
  busy(rig);
  setRules(rig, []);
  rig.vault.userRename(C_MD, ARCHIVE_C);
  receive(rig);
  setRules(rig, ["archive"]);
  rig.run();
  assert.deepEqual(deletes(rig), [], "archive/ was synced when the user moved F2 there");
  assert.deepEqual(movesOf(rig, F2), [ARCHIVE_C], "F2's move is sent as a move");
});

test("seed 5728: a folder moved between two changes, into a folder included only between them", () => {
  const rig = synced(["archive"]).ready();
  busy(rig);
  setRules(rig, []);
  rig.vault.userRenameFolder(path("notes"), path("archive/notes"));
  receive(rig);
  setRules(rig, ["archive"]);
  rig.run();
  assert.deepEqual(deletes(rig), []);
});

// Near misses: these behave the same with and without the mark.

test("seed 1413 near miss: a move made after the second change, into the folder it excludes, is a delete marked moved out", () => {
  const rig = synced().ready();
  busy(rig);
  setRules(rig, ["daily"]);
  setRules(rig, ["archive"]);
  rig.vault.userRename(C_MD, ARCHIVE_C);
  receive(rig);
  rig.run();
  assert.deepEqual(deletes(rig), [{ file: F2, movedOut: true }]);
  assert.deepEqual(movesOf(rig, F2), []);
});

test("seed 2793 near miss: a move into a folder the held rules already excluded, received before another change, is a delete marked moved out", () => {
  const rig = synced(["archive"]).ready();
  busy(rig);
  rig.vault.userRename(C_MD, ARCHIVE_C);
  receive(rig);
  setRules(rig, ["archive", "daily"]);
  rig.run();
  assert.deepEqual(deletes(rig), [{ file: F2, movedOut: true }], "the user moved F2 out");
  assert.deepEqual(movesOf(rig, F2), []);
});

test("seed 5728 near miss: a move received before the first of two changes, into a folder the held rules exclude, is a delete marked moved out", () => {
  const rig = synced(["archive"]).ready();
  busy(rig);
  rig.vault.userRename(C_MD, ARCHIVE_C);
  receive(rig);
  setRules(rig, []);
  setRules(rig, ["archive"]);
  rig.run();
  assert.deepEqual(deletes(rig), [{ file: F2, movedOut: true }]);
  assert.deepEqual(movesOf(rig, F2), []);
});

test("seed 5728 near miss: a move received after the last change, into a folder it excludes again, is a delete marked moved out", () => {
  const rig = synced(["archive"]).ready();
  busy(rig);
  setRules(rig, []);
  setRules(rig, ["archive"]);
  rig.vault.userRename(C_MD, ARCHIVE_C);
  receive(rig);
  rig.run();
  assert.deepEqual(deletes(rig), [{ file: F2, movedOut: true }]);
  assert.deepEqual(movesOf(rig, F2), []);
});

test("seed 2793 near miss: a move inside the synced set received before a change is still a move", () => {
  const rig = synced().ready();
  busy(rig);
  rig.vault.userRename(C_MD, B_MD);
  receive(rig);
  setRules(rig, ["archive"]);
  rig.run();
  assert.deepEqual(deletes(rig), []);
  assert.deepEqual(movesOf(rig, F2), [B_MD]);
});

test("seed 2793 near miss: the user's delete received before the change is sent as the user's delete", () => {
  const rig = synced().ready();
  busy(rig);
  rig.vault.userDelete(C_MD);
  receive(rig);
  setRules(rig, ["notes"]);
  rig.run();
  assert.deepEqual(deletes(rig), [{ file: F2, movedOut: false }]);
});

// The mirror (seed 1310): a rename made while the held rules excluded its target, recorded after
// the rules that include the target were read.

/** The startup scan lists the vault; the event it makes of a file it finds will stand first. */
function scanning(excluded: string[], more: ReturnType<typeof binding>[] = []): Rig {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: excluded.map(path) } } }, [
    binding({ fileId: F2, path: C_MD, base: rev("R7") }),
    ...more,
  ]);
  rig.vault.seedFile(path("daily/found-by-scan.md"), text(C3));
  const open = rig.boot((effect) => effect.kind === "vault-list");
  assert.equal(open?.kind, "vault-list", "the startup scan is listing the vault");
  return rig;
}

function finish(rig: Rig): void {
  rig.run();
  rig.answerPulls();
  rig.run();
}

test("seed 1310: a move out of the synced set received before its folder is included again is a delete marked moved out, and the file is a new file there", () => {
  const rig = scanning(["archive"]);
  rig.vault.userRename(C_MD, ARCHIVE_C);
  receive(rig);
  setRules(rig, []);
  finish(rig);
  assert.deepEqual(deletes(rig), [{ file: F2, movedOut: true }], "archive/ was excluded then");
  assert.deepEqual(movesOf(rig, F2), []);
  assert.ok(creates(rig).includes(ARCHIVE_C), "the local file is the user's new file there");
});

test("seed 1310: a folder moved into an excluded folder before it is included again", () => {
  const rig = scanning(["archive"]);
  rig.vault.userRenameFolder(path("notes"), path("archive/notes"));
  receive(rig);
  setRules(rig, []);
  finish(rig);
  assert.ok(deletes(rig).some((d) => d.file === F2 && d.movedOut));
  assert.deepEqual(movesOf(rig, F2), []);
});

test("decision BE: a rename inside an excluded folder received before the folder is included records no move and no delete", () => {
  const F9 = fileId("F9");
  const rig = scanning(
    ["archive"],
    [binding({ fileId: F9, path: ARCHIVE_C, base: rev("R9"), baseHash: hashOf(C2) })],
  );
  rig.vault.seedFile(ARCHIVE_C, text(C2));
  rig.vault.userRename(ARCHIVE_C, path("archive/d.md"));
  receive(rig);
  setRules(rig, []);
  finish(rig);
  assert.deepEqual(deletes(rig), []);
  assert.deepEqual(movesOf(rig, F9), []);
});

test("seed 1310 near miss: a move received after the folder is included again is a move", () => {
  const rig = scanning(["archive"]);
  setRules(rig, []);
  rig.vault.userRename(C_MD, ARCHIVE_C);
  receive(rig);
  finish(rig);
  assert.deepEqual(deletes(rig), []);
  assert.deepEqual(movesOf(rig, F2), [ARCHIVE_C]);
});

test("seed 1310 near miss: a move inside the synced set received before the change is still a move", () => {
  const rig = scanning(["archive"]);
  rig.vault.userRename(C_MD, B_MD);
  receive(rig);
  setRules(rig, []);
  finish(rig);
  assert.deepEqual(deletes(rig), []);
  assert.deepEqual(movesOf(rig, F2), [B_MD]);
});
