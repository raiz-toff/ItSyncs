/**
 * Data-model 3.10, FR-045, SP-039: a vault event the device had received when the selective-sync
 * rules changed is recorded under the rules it held then, also behind a save the device recorded
 * after a later rename (`deferPastRename`): that save is still an event received before the
 * change. The cases are the audit's X1a and X1b (`h121`, `audit-exclusion-events-before-change`)
 * and the mirror of X1b: a delete the user made BEFORE excluding the folder is the user's delete
 * and is sent, with nothing marked moved out.
 *
 * Near miss (seeds 451, 526 and 869): a file a scan found tells of the vault as it is now, so it
 * is recorded under the NEW rules, also when an event received before the change waits behind it.
 *
 * And a pulled write that rewrites the waiting list keeps the rewritten events among those
 * received before the change, also when the rewrite drops or adds an event.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { forgetEventsAt } from "#src/pull/intents.js";
import type { PendingEvent } from "#src/state.js";
import { A_MD, B_MD, binding, C2, C3, fileId, path, Rig, rev, text } from "./harness.js";

const ARCHIVE_OLD = path("archive/old.md");
const BUSY = path("notes/busy.md");
const C_MD = path("notes/c.md");
const F1 = fileId("F1");
const F2 = fileId("F2");
const F3 = fileId("F3");

/** Hands the device every due vault event as an input, without letting it work. */
function receive(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

/** The user saves a file, so the device starts recording it and later events wait. */
function busy(rig: Rig): void {
  rig.vault.userSave(BUSY, text(C2));
  receive(rig);
  assert.notEqual(rig.state.job, null, "the device is recording the save");
}

function setRules(rig: Rig, excluded: string[]): void {
  rig.capabilities.setRules({ excludedFolders: excluded.map(path) });
  rig.step({ kind: "selective-sync-changed" });
}

function movesOf(rig: Rig, file: string): number {
  return rig
    .queue()
    .filter(
      (item) =>
        item.kind === "move" &&
        item.target.kind === "members" &&
        item.target.members.some((m) => m.target.kind === "file" && m.target.file === file),
    ).length;
}

function creates(rig: Rig): string[] {
  return rig
    .queue()
    .flatMap((item) =>
      item.kind === "create" && item.target.kind === "path" ? [item.target.path] : [],
    );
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

/** A ready device that excludes nothing: F1 at notes/a.md, F2 at notes/c.md, F3 in archive/. */
function nothingExcluded(): Rig {
  return Rig.synced({ capabilities: { rules: { excludedFolders: [] } } }, [
    binding({ fileId: F2, path: C_MD, base: rev("R7") }),
    binding({ fileId: F3, path: ARCHIVE_OLD, base: rev("R8") }),
  ]).ready();
}

test("FR-045, data-model 3.10: a delete received before the folder was excluded is sent as the user's delete, behind a save the device recorded after a rename", () => {
  const rig = nothingExcluded();
  busy(rig);
  // Elsewhere the user edits and renames F2. The user deletes F3 in archive/, and only then
  // excludes archive/.
  rig.vault.userSave(C_MD, text(C3));
  rig.vault.userRename(C_MD, B_MD);
  rig.vault.userDelete(ARCHIVE_OLD);
  receive(rig);
  setRules(rig, ["archive"]);
  rig.run();
  assert.deepEqual(
    deletes(rig).filter((d) => d.file === F3),
    [{ file: F3, movedOut: false }],
    "archive/ was synced when the user deleted F3: the delete is the user's",
  );
});

test("near miss: the same delete received after the folder was excluded sends no delete", () => {
  const rig = nothingExcluded();
  busy(rig);
  rig.vault.userSave(C_MD, text(C3));
  rig.vault.userRename(C_MD, B_MD);
  receive(rig);
  setRules(rig, ["archive"]);
  rig.vault.userDelete(ARCHIVE_OLD);
  receive(rig);
  rig.run();
  assert.deepEqual(
    deletes(rig).filter((d) => d.file === F3),
    [],
  );
});

test("near miss: a move into a folder received after the folder was excluded is a delete marked moved out, behind a save the device recorded after a rename", () => {
  const rig = nothingExcluded();
  busy(rig);
  rig.vault.userSave(C_MD, text(C3));
  rig.vault.userRename(C_MD, B_MD);
  receive(rig);
  setRules(rig, ["archive"]);
  rig.vault.userRename(A_MD, path("archive/a.md"));
  receive(rig);
  rig.run();
  assert.deepEqual(
    deletes(rig).filter((d) => d.file === F1),
    [{ file: F1, movedOut: true }],
  );
});

test("data-model 3.10: the rules are not read again while an event received before the change waits behind an event the device made", () => {
  const rig = nothingExcluded();
  busy(rig);
  rig.vault.userSave(C_MD, text(C3));
  rig.vault.userRename(C_MD, B_MD);
  rig.vault.userDelete(ARCHIVE_OLD);
  receive(rig);
  setRules(rig, ["archive"]);
  const read = rig.run((effect) => effect.kind === "read-capabilities");
  assert.equal(read?.kind, "read-capabilities", "the rules are read again");
  assert.deepEqual(rig.state.events, [], "after every event received before the change");
});

test("data-model 3.10: a rewrite of the waiting list that drops an event keeps the rewritten events among those received before the change", () => {
  const rig = nothingExcluded();
  const save: PendingEvent = { kind: "modify", path: A_MD };
  const gone: PendingEvent = { kind: "delete", path: A_MD };
  const other: PendingEvent = { kind: "delete", path: ARCHIVE_OLD };
  const events = [save, gone, other];
  const state = {
    ...rig.state,
    events,
    capabilities: { ...rig.state.capabilities, stale: true, receivedBefore: events },
  };
  // The device wrote F1 at notes/a.md: the save there is dropped and the delete is marked.
  const after = forgetEventsAt(state, 3, A_MD, F1);
  assert.equal(after.events.length, 2, "the save is dropped");
  assert.notEqual(after.events[0], gone, "the delete is a new object");
  assert.deepEqual(after.capabilities.receivedBefore, after.events);
  assert.equal(after.capabilities.receivedBefore?.[0], after.events[0]);
  assert.equal(after.capabilities.receivedBefore?.[1], other);
});

test("near miss: an event received after the change is not counted as received before it by such a rewrite", () => {
  const rig = nothingExcluded();
  const save: PendingEvent = { kind: "modify", path: A_MD };
  const gone: PendingEvent = { kind: "delete", path: A_MD };
  const later: PendingEvent = { kind: "delete", path: A_MD };
  const state = {
    ...rig.state,
    events: [save, gone, later],
    capabilities: { ...rig.state.capabilities, stale: true, receivedBefore: [save, gone] },
  };
  const after = forgetEventsAt(state, 3, A_MD, F1);
  assert.equal(after.events.length, 2);
  assert.deepEqual(after.capabilities.receivedBefore, [after.events[0]]);
  assert.equal(after.capabilities.receivedBefore?.[0], after.events[0]);
});

test("FR-045, SP-039: a move into a folder received before the folder was excluded stays a move, behind a save the device recorded after a rename", () => {
  const rig = nothingExcluded();
  busy(rig);
  // The user edits F1, moves F1 and F2 into archive/, and only then excludes archive/.
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.userRename(A_MD, path("archive/a.md"));
  rig.vault.userRename(C_MD, path("archive/c.md"));
  receive(rig);
  setRules(rig, ["archive"]);
  rig.run();
  assert.deepEqual(deletes(rig), [], "archive/ was synced when the user moved the files there");
  assert.equal(movesOf(rig, F2), 1, "F2's move is sent as a move");
  assert.equal(movesOf(rig, F1), 1, "F1's move is sent as a move");
});

test("near miss (seeds 451, 526, 869): a file the startup scan found in a folder the user has excluded since is not sent, with an event received before the change behind it", () => {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [] } } }, [
    binding({ fileId: F2, path: C_MD, base: rev("R7") }),
  ]);
  // A file the user made in archive/ while the device was down: the scan finds it.
  rig.vault.seedFile(path("archive/found-by-scan.md"), text(C2));
  const open = rig.boot((effect) => effect.kind === "vault-list");
  assert.equal(open?.kind, "vault-list", "the startup scan is listing the vault");
  rig.vault.userRename(C_MD, B_MD);
  receive(rig);
  setRules(rig, ["archive"]);
  rig.run();
  rig.answerPulls();
  rig.run();
  assert.deepEqual(creates(rig), [], "the found file is recorded under the new rules: not sent");
  assert.equal(movesOf(rig, F2), 1, "the user's rename is sent");
});
