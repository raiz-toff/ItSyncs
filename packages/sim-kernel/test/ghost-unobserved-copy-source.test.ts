/**
 * Seeds 113, 271, 288 and 949: the device holds a queued edit of F carrying a version the user
 * saved at P, and the user then deletes that file, or moves it away, without the device taking it
 * in. The edit ends as a conflict copy G, which the server puts at its own copy path. The device
 * binds G and moves the local file it believes it holds to that path; the file is gone, so G stands
 * at the copy path with a missing item. That item is explained by the user's action at the path
 * the copied version was saved at. A removal the device took in, a removal before the save, the
 * user's file back at that path, a copy of another file's version, another path than the one the
 * server gave the copy, or a later choice to download the copy explain nothing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceId, FileId, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, C3, F, file, h, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const COPY = path("notes/a-copy.md");
const Q = path("notes/q.md");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

/** A saves C2 over F at P and records it as an edit of F (the queue item reaches its store). */
function editOfF(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("O2"),
    contentHash: C2,
    target: { file: F },
  });
}

/** A's conflict copy O2 of C2, committed as `copy` at `at` and acknowledged. */
function copied(w: World, copy: FileId = G, at: VaultPath = COPY): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O2"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O2", rev: "RG", kind: "conflict-copy", hash: C2, file: copy, path: at });
  w.decide(A, "O2", "conflict-copy", "conflict-copy", {
    base: R1,
    hash: C2,
    revisions: [rev("RG")],
  });
  w.acknowledge(A, "O2", "conflict-copy", rev("RG"), C2);
}

function remove(w: World, how: "delete" | "move"): void {
  if (how === "delete") w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  else w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
}

function world(how: "delete" | "move", options: { observed?: boolean } = {}): World {
  const w = new World();
  editOfF(w);
  if (options.observed !== true) crash(w);
  remove(w, how);
  if (options.observed !== true) restart(w);
  copied(w);
  return w;
}

test("a copy bound at its own server path is explained by the unobserved delete of the file its version was saved in", () => {
  const w = world("delete");
  assert.equal(w.ledger.unobservedRemovalExplains(A, G, COPY), true);
});

test("a copy bound at its own server path is explained by the unobserved move of that file away", () => {
  const w = world("move");
  assert.equal(w.ledger.unobservedRemovalExplains(A, G, COPY), true);
});

test("near miss: a delete or move the device took in explains nothing for the copy at its server path", () => {
  for (const how of ["delete", "move"] as const) {
    const w = world(how, { observed: true });
    assert.equal(w.ledger.unobservedRemovalExplains(A, G, COPY), false, how);
  }
});

test("near miss: no removal at all explains nothing for the copy at its server path", () => {
  const w = new World();
  editOfF(w);
  crash(w);
  restart(w);
  copied(w);
  assert.equal(w.ledger.unobservedRemovalExplains(A, G, COPY), false);
});

test("near miss: a path that is neither the user's nor the one the server gave the copy is not explained", () => {
  const w = world("delete");
  assert.equal(w.ledger.unobservedRemovalExplains(A, G, path("notes/z.md")), false);
  assert.equal(w.ledger.unobservedRemovalExplains(A, G, Q), false);
});

test("near miss: a file that is no copy made by this device's operation is not explained at the copy path", () => {
  const w = world("delete");
  assert.equal(w.ledger.unobservedRemovalExplains(A, file("H"), COPY), false);
});

test("near miss: an unobserved delete of another logical file explains nothing for the copy", () => {
  const w = new World();
  editOfF(w);
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C3,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: Q, localHash: C3 });
  restart(w);
  copied(w);
  assert.equal(w.ledger.unobservedRemovalExplains(A, G, COPY), false);
});

test("near miss: an unobserved move away made before the copied version was saved explains nothing", () => {
  const w = new World();
  crash(w);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  restart(w);
  editOfF(w);
  copied(w);
  assert.equal(w.ledger.unobservedRemovalExplains(A, G, COPY), false);
});

test("near miss: the user's file saved again at the path it was deleted from ends the explanation", () => {
  const w = new World();
  editOfF(w);
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  restart(w);
  crash(w);
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: h("c9"),
    derivedFromHash: null,
    priorLocalHash: null,
  });
  restart(w);
  copied(w);
  const again = w.ledger.log.saves.at(-1);
  const first = w.ledger.log.saves.at(0);
  // The harness judges the file saved at the emptied path to continue the deleted one.
  assert.equal(
    again !== undefined &&
      first !== undefined &&
      w.ledger.identity.canonical(again.logical) === w.ledger.identity.canonical(first.logical),
    true,
  );
  assert.equal(w.ledger.unobservedRemovalExplains(A, G, COPY), false);
});

test("near miss: a choice to download the copy again after the delete ends the explanation", () => {
  const w = world("delete");
  w.ledger.recordDownloadAgainChoice({ device: A, file: G });
  assert.equal(w.ledger.unobservedRemovalExplains(A, G, COPY), false);
});

interface MovedFirst {
  /** Where the device durably reported F missing after the removal, or null for no report. */
  readonly reported?: VaultPath | null;
  readonly reportFirst?: boolean;
}

/** A takes the user's move of F's file to Q in; the user then deletes it there unseen. */
function movedThenRemoved(shape: MovedFirst = {}): boolean {
  const { reported = Q, reportFirst = false } = shape;
  const w = new World();
  editOfF(w);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({
    device: A,
    files: [F],
    queued: [],
    kind: "move",
    toPaths: [Q],
  });
  w.ledger.judgeUnobserved(A);
  if (reported !== null && reportFirst) w.ledger.noteMissingItem(A, F, reported);
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
  restart(w);
  if (reported !== null && !reportFirst) w.ledger.noteMissingItem(A, F, reported);
  copied(w);
  return w.ledger.unobservedRemovalExplains(A, G, COPY);
}

test("user-choices seed 630: so it is where the device then reported the copied file missing", () => {
  assert.equal(movedThenRemoved(), true);
});

test("near miss: no report, one at another path, one before the removal", () => {
  assert.equal(movedThenRemoved({ reported: null }), false);
  assert.equal(movedThenRemoved({ reported: path("notes/x.md") }), false);
  assert.equal(movedThenRemoved({ reportFirst: true }), false);
});
