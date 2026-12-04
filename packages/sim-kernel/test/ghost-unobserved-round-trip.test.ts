/**
 * Owner decision F (2026-11-22), same path, with a round trip the device never saw (seed 255,
 * crash-heavy, full length, device A). The device knows file F at P. While it is down the user moves
 * F from P to Q and back to P, then deletes it, and later saves a new file at P. For the device F
 * never moved: P held F and now holds other bytes. So the new file continues F, as decision F says
 * for a path an unobserved delete emptied, and the device may send it as an edit of F.
 *
 * The rule "the file reached this path only by a move the device never took in" (FR-045: the device
 * never bound the path to it) is about a file the device last knew elsewhere. A file that only came
 * back to where the device last knew it has not, for the device, moved at all.
 *
 * Still reported: the same edit when the device last knew the file elsewhere (it took in the move
 * away from P before going down), and when the file had never been at P before the unobserved move.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import type { UserSave } from "../src/ghost/ledger.js";
import { A, C1, C2, C3, F, file, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("archive/q.md");
const G = file("G");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function move(w: World, fromPath: typeof P, toPath: typeof P): void {
  w.ledger.recordUserMove({ device: A, fromPath, toPath, leavesSyncedSet: false });
}

function saveNew(w: World, at: typeof P, hash: ContentHash): UserSave {
  return w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** A reads the file at `at` and sends it as an edit of `target`. */
function editOf(w: World, target: typeof F, at: typeof P, hash: ContentHash): string[] {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: target,
    path: at,
    base: R1,
    contentHash: hash,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("decision F: a new file saved where the file was continues it, though the user moved it away and back while the device was down", () => {
  const w = new World();
  crash(w);
  move(w, P, Q);
  move(w, Q, P);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  restart(w);
  const save = saveNew(w, P, C3);
  assert.equal(w.ledger.identity.continuedFrom(save.version)?.contentHash, C1);
  assert.deepEqual(editOf(w, F, P, C3), []);
});

test("decision F: the same when the device restarts between the round trip and the delete", () => {
  const w = new World();
  crash(w);
  move(w, P, Q);
  move(w, Q, P);
  restart(w);
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  restart(w);
  saveNew(w, P, C3);
  assert.deepEqual(editOf(w, F, P, C3), []);
});

test("still reported: the device took in the move away, so the file came back to a path it no longer binds", () => {
  const w = new World();
  move(w, P, Q);
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  crash(w);
  move(w, Q, P);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  restart(w);
  saveNew(w, P, C3);
  assert.deepEqual(editOf(w, F, P, C3), ["G3:conflicting-link"]);
});

test("still reported: a file the device knows at Q, moved to P and deleted there while down, is not continued at P", () => {
  const w = new World();
  // G is a second server file the device holds at Q.
  w.commit({ op: "O2", rev: "R2", kind: "create", hash: C2, file: G, path: Q });
  w.ledger.recordSeedFile({ device: A, path: Q, contentHash: C2 });
  // F leaves P with the device looking, so P is empty for the device.
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "delete" });
  crash(w);
  move(w, Q, P);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  restart(w);
  saveNew(w, P, C3);
  assert.deepEqual(editOf(w, G, P, C3), ["G3:conflicting-link"]);
});
