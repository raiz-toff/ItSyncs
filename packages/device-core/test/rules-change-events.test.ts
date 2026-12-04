/**
 * Vault events and a change of selective-sync rules (FR-045, SP-039, data-model 3.8, seed 129). An
 * event the device received before the rules changed is recorded under the rules it held; the
 * rules are read again before any event received after the change is recorded. The marker that
 * separates the two is volatile.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceEffect } from "#src/index.js";
import { A_MD, binding, C1, C2, fileId, path, Rig, rev, text } from "./harness.js";

const ARCHIVE = path("archive");
const ARCHIVE_A = path("archive/a.md");
const ARCHIVE_X = path("archive/x.md");
const BUSY = path("notes/busy.md");
const C_MD = path("notes/c.md");
const ARCHIVE_C = path("archive/c.md");
const F1 = fileId("F1");
const F2 = fileId("F2");

/** A ready device holding F1 at notes/a.md, with `archive` excluded. */
function excludingArchive(): Rig {
  return Rig.synced({ capabilities: { rules: { excludedFolders: [ARCHIVE] } } }).ready();
}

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

/** The rules now exclude nothing, and the device is told so. */
function includeEverything(rig: Rig): void {
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.step({ kind: "selective-sync-changed" });
}

function queued(rig: Rig) {
  return rig.queue().map((item) => ({
    kind: item.kind,
    path: item.target.kind === "path" ? item.target.path : null,
    file: item.target.kind === "file" ? item.target.file : null,
    movedOut: item.kind === "delete" ? item.movedOutOfSyncedSet : undefined,
  }));
}

const isRead = (effect: DeviceEffect) => effect.kind === "read-capabilities";

test("FR-045: a move the device received before the rules changed is recorded under the rules it held", () => {
  const rig = excludingArchive();
  busy(rig);
  rig.vault.userRename(A_MD, ARCHIVE_A);
  receive(rig);
  includeEverything(rig);
  rig.run();
  const deletes = rig.queue().filter((item) => item.kind === "delete");
  assert.equal(deletes.length, 1, "archive/ was excluded when the user moved the file");
  assert.equal(deletes[0]?.kind === "delete" && deletes[0].movedOutOfSyncedSet, true);
});

test("FR-045, seed 129: a move the device received after the rules changed is recorded under the new rules", () => {
  const rig = excludingArchive();
  busy(rig);
  includeEverything(rig);
  rig.vault.userRename(A_MD, ARCHIVE_A);
  receive(rig);
  rig.run();
  assert.deepEqual(
    rig.queue().filter((item) => item.kind === "delete"),
    [],
    "no delete marked moved out of the synced set",
  );
  const moves = rig.queue().filter((item) => item.kind === "move");
  assert.equal(moves.length, 1, "the move stays a move of F1 inside the synced set");
  assert.equal(rig.read(ARCHIVE_A) !== null, true);
});

/** A ready device holding F1 at notes/a.md and F2 at notes/c.md, with `archive` excluded. */
function twoFiles(): Rig {
  return Rig.synced({ capabilities: { rules: { excludedFolders: [ARCHIVE] } } }, [
    binding({ fileId: F2, path: C_MD, base: rev("R7") }),
  ]).ready();
}

test("FR-045: the rules are read again before the first event received after the change, not before", () => {
  const rig = twoFiles();
  busy(rig);
  rig.vault.userRename(A_MD, ARCHIVE_A);
  receive(rig);
  includeEverything(rig);
  rig.vault.userRename(C_MD, ARCHIVE_C);
  receive(rig);
  const steps: string[] = [];
  const recorded = new Set<string>();
  for (let guard = 0; guard < 1000; guard++) {
    const open = rig.run((effect) => isRead(effect) || effect.kind === "device-commit");
    if (open === null) break;
    if (isRead(open)) steps.push("rules");
    else if (open.kind === "device-commit") {
      for (const item of open.transaction.putQueue ?? []) {
        // A later commit of the same item only changes its status.
        if (!recorded.has(item.operationId)) steps.push(item.kind);
        recorded.add(item.operationId);
      }
    }
    rig.run((effect) => effect !== open);
  }
  assert.deepEqual(
    steps.filter((step) => step === "rules" || step === "delete" || step === "move"),
    ["delete", "rules", "move"],
    "the move made before the change is recorded, then the rules are read, then the later move",
  );
  const items = queued(rig);
  assert.deepEqual(
    items.filter((item) => item.kind === "delete").map((item) => [item.file, item.movedOut]),
    [[F1, true]],
  );
  assert.equal(items.filter((item) => item.kind === "move").length, 1, "F2 moves inside the set");
});

test("FR-045, SP-039: several events on each side of a change, then a rescan of the widened folder", () => {
  const rig = twoFiles();
  busy(rig);
  // Before the change: a move out, and a new file inside the excluded folder.
  rig.vault.userRename(A_MD, ARCHIVE_A);
  rig.vault.userSave(path("archive/y.md"), text("why"));
  receive(rig);
  includeEverything(rig);
  // After the change: a move into the folder now synced, and a save there.
  rig.vault.userRename(C_MD, ARCHIVE_C);
  rig.vault.userSave(ARCHIVE_X, text(C2));
  receive(rig);
  rig.run();
  const items = queued(rig);
  assert.deepEqual(
    items.filter((item) => item.kind === "delete").map((item) => [item.file, item.movedOut]),
    [[F1, true]],
    "only the move made under the old rules leaves the set; the change itself deletes nothing",
  );
  assert.equal(items.filter((item) => item.kind === "move").length, 1, "F2's move stays a move");
  const created = items.flatMap((item) => (item.kind === "create" ? [item.path] : [])).sort();
  // archive/y.md was saved under the old rules; the rescan the widened rule schedules takes it in,
  // and the moved-out file comes back as a new file once its exclusion is released (decision I).
  assert.deepEqual(created, [ARCHIVE_A, ARCHIVE_X, "archive/y.md", BUSY].sort());
  assert.equal(rig.read(ARCHIVE_C), C1);
});

test("data-model 3.8: a crash between the change and the events loses only the volatile marker, and the restart scans", () => {
  const rig = excludingArchive();
  busy(rig);
  rig.vault.userRename(A_MD, ARCHIVE_A);
  receive(rig);
  includeEverything(rig);
  rig.vault.userSave(ARCHIVE_X, text(C2));
  receive(rig);
  rig.crash();
  rig.boot();
  rig.answerPulls();
  rig.run();
  const items = queued(rig);
  // The event list and the marker are gone. Boot reads the rules before any work, and its scan
  // records what is on disk under them: no delete and no move (FR-045, FR-119), F1 missing, and
  // the files found under archive/ as new files.
  assert.ok(!items.some((item) => item.kind === "delete" || item.kind === "move"));
  const created = items.flatMap((item) => (item.kind === "create" ? [item.path] : [])).sort();
  assert.deepEqual(created, [ARCHIVE_A, ARCHIVE_X, BUSY].sort());
});
