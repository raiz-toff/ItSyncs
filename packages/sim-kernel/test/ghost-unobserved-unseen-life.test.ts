/**
 * Owner decision F (2026-11-22) judged at the restart, with a file that came and went while the
 * device was down (seed 134, crash-heavy, 41 actions, device A). While the device is down the user
 * deletes the file F at P, saves a new file there, moves that file away to Q and saves another new
 * file at P. The device never knew the file in between, so for it P simply holds other bytes than
 * F's: it sends the last file as an edit of F, and the file now at Q as a create. A save made after
 * the restart already continues F (`#unseenLifeBefore`); the same holds when every action falls in
 * one down time and is judged together, by the chain rule of seed 494 (`#foldEachIntoVacated`,
 * `#firstStartedAt`): the last file continues the one in between and, through it, F.
 *
 * Still reported: the same edit when the device took in the delete of F, and the bytes of the file
 * that moved away sent as an edit of F.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import type { UserSave } from "../src/ghost/ledger.js";
import { A, C1, C2, C3, F, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("archive/q.md");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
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

/** A reads `hash` at `at` and sends it as an edit of F. */
function editOfF(w: World, at: typeof P, hash: ContentHash): string[] {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: hash,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

function downTime(w: World): UserSave {
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  saveNew(w, P, C2);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  return saveNew(w, P, C3);
}

test("decision F: a file saved where a file came and went while down continues the file the device knew", () => {
  const w = new World();
  crash(w);
  const last = downTime(w);
  restart(w);
  assert.deepEqual(editOfF(w, P, C3), []);
  assert.equal(w.ledger.identity.canonical(last.logical), w.ledger.identity.linkOf(F));
});

test("decision F: the same when the file in between was deleted instead of moved away", () => {
  const w = new World();
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  saveNew(w, P, C2);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  saveNew(w, P, C3);
  restart(w);
  assert.deepEqual(editOfF(w, P, C3), []);
});

test("still reported: the same edit when the device took in the delete of F before it went down", () => {
  const w = new World();
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "delete" });
  crash(w);
  saveNew(w, P, C2);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  saveNew(w, P, C3);
  restart(w);
  assert.deepEqual(editOfF(w, P, C3), ["G3:conflicting-link"]);
});

test("still reported: the bytes of the file that moved away, sent as an edit of F", () => {
  const w = new World();
  crash(w);
  downTime(w);
  restart(w);
  assert.deepEqual(editOfF(w, Q, C2), ["G3:conflicting-link"]);
});
