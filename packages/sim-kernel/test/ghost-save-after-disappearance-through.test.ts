/**
 * FR-119 and decision F with a scripted disappearance (seed 1338, device B). While the device is
 * down the harness makes F's local copy disappear from P with no vault event, the user moves another
 * file onto P, deletes it there and saves a new file at P. The device took in none of it and still
 * binds P to F, so it sends the new file as an edit of F, as when F left by a user delete or move it
 * never took in (`ghost-vacated-through-unseen`). Still reported: no disappearance, one on another
 * device, and a device that read the file that passed through.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, B, C2, C3, F, file, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("notes/b.md");
const FB = file("FB");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function move(w: World, from: VaultPath, to: VaultPath): void {
  w.ledger.recordUserMove({ device: A, fromPath: from, toPath: to, leavesSyncedSet: false });
}

function save(w: World, at: VaultPath, hash: ContentHash, prior: ContentHash | null = null) {
  return w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: prior,
    priorLocalHash: prior,
  });
}

/** Device A's scan reads P and sends what it holds as an edit of F, the file it binds there. */
function sendEditOfF(w: World, hash: ContentHash): void {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: hash,
  });
}

const clauses = (w: World): string[] => w.ledger.identity.findings.map((f) => f.clause);

interface Shape {
  readonly disappears?: DeviceId | null;
  readonly readThere?: boolean;
}

function shape({ disappears = A, readThere = false }: Shape = {}): World {
  const w = new World();
  w.commit({ op: "OB", rev: "RB", kind: "create", hash: C3, file: FB, path: Q });
  w.ledger.recordSeedFile({ device: A, path: Q, contentHash: C3 });
  crash(w);
  if (disappears !== null) {
    w.ledger.recordScriptedDisappearance({ device: disappears, path: P, file: F });
  }
  move(w, Q, P);
  if (readThere) w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  save(w, P, C2);
  restart(w);
  sendEditOfF(w, C2);
  return w;
}

test("a save where a file disappeared and another passed through unseen continues the first", () => {
  const w = shape();
  assert.deepEqual(clauses(w), []);
  assert.equal(w.ledger.identity.occupant(A, P)?.logical, w.ledger.identity.linkOf(F));
});

test("still reported: nothing disappeared", () => {
  assert.deepEqual(clauses(shape({ disappears: null })), ["G3:conflicting-link"]);
});

test("still reported: the disappearance was on another device", () => {
  assert.deepEqual(clauses(shape({ disappears: B })), ["G3:conflicting-link"]);
});

test("still reported: the device read the file that passed through", () => {
  assert.deepEqual(clauses(shape({ readThere: true })), ["G3:conflicting-link"]);
});
