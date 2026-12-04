/**
 * Owner decision F2 (2026-11-22) with a file that left the path and came back (seed 314,
 * crash-heavy, 108 actions, device B). While the device is down the user removes synced file A from
 * P, moves synced file B onto P, moves B on to another path and then back onto P. For the device
 * nothing differs from one move: P, still bound to A's server file, holds B's bytes, so it sends
 * them as an edit of A's file. The checker remembers what B found at P the first time it came.
 *
 * Still reported: the same edit when the device took in B's first move onto P, or A's delete.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId } from "@obsidockd/protocol";
import { A, B, C1, C3, F, file, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("notes/b.md");
const X = path("daily/b.md");
const FB = file("FB");

/** A world where both devices also hold B at Q, synced as server file FB with content C3. */
function twoFiles(): World {
  const w = new World();
  w.commit({ op: "OB", rev: "RB", kind: "create", hash: C3, file: FB, path: Q });
  for (const device of [A, B]) {
    w.ledger.recordSeedFile({ device, path: Q, contentHash: C3 });
  }
  w.syncDevices();
  return w;
}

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

function queuedOnA(w: World, files: readonly FileId[]): void {
  w.ledger.recordPathOperationQueued({ device: A, files, queued: [] });
}

/** Device A reads P and sends what it holds as an edit of F, the file it binds there. */
function editOfF(w: World): string[] {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: C3,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("decision F2: B moved onto A's path, away and back while down: B's bytes go to A's file as an edit", () => {
  const w = twoFiles();
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  move(w, Q, P);
  move(w, P, X);
  move(w, X, P);
  restart(w);
  assert.deepEqual(editOfF(w), []);
  assert.equal(w.ledger.identity.linkOf(FB) === w.ledger.identity.linkOf(F), false);
});

test("decision F2: the same when B went there and back twice", () => {
  const w = twoFiles();
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  move(w, Q, P);
  move(w, P, X);
  move(w, X, P);
  move(w, P, Q);
  move(w, Q, P);
  restart(w);
  assert.deepEqual(editOfF(w), []);
});

test("still reported: the device took in B's first move onto A's path", () => {
  const w = twoFiles();
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  move(w, Q, P);
  queuedOnA(w, [FB]);
  crash(w);
  move(w, P, X);
  move(w, X, P);
  restart(w);
  assert.deepEqual(editOfF(w), ["G3:conflicting-link"]);
});

test("still reported: the device took in A's delete before B came, left and came back", () => {
  const w = twoFiles();
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  queuedOnA(w, [F]);
  crash(w);
  move(w, Q, P);
  move(w, P, X);
  move(w, X, P);
  restart(w);
  assert.deepEqual(editOfF(w), ["G3:conflicting-link"]);
});

test("not covered by the rule, so still reported: another file came to A's path between B's two visits", () => {
  const w = twoFiles();
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  move(w, Q, P);
  move(w, P, X);
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C1,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  move(w, X, P);
  restart(w);
  assert.deepEqual(editOfF(w), ["G3:conflicting-link"]);
});
