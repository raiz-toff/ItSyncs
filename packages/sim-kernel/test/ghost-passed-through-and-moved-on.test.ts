/**
 * Decision F, same path (seed 2844, device C). The user deletes F's file at P, which the device
 * never takes in. While the device is down the user moves another file onto P and on from there to
 * a third path, and saves a new file at P. The device never saw the other file at P, so for it P
 * still holds F, and it sends the new file as an edit of F. Still separate: the device read the
 * other file's bytes at P, and a device that queued F's delete.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, C3, F, file, P, path, World } from "./invariant-fixtures.js";

const Q = path("notes/q.md");
const ON = path("archive/on.md");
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

interface Shape {
  readonly readThere?: boolean;
  readonly deleteQueued?: boolean;
}

function shape({ readThere = false, deleteQueued = false }: Shape = {}): World {
  const w = new World();
  w.commit({ op: "OB", rev: "RB", kind: "create", hash: C3, file: FB, path: Q });
  w.ledger.recordSeedFile({ device: A, path: Q, contentHash: C3 });
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  if (deleteQueued) {
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "delete" });
  }
  crash(w);
  move(w, Q, P);
  if (readThere) w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  move(w, P, ON);
  save(w, P, C2);
  restart(w);
  return w;
}

const continuesF = (w: World): boolean =>
  w.ledger.identity.occupant(A, P)?.logical === w.ledger.identity.linkOf(F);

test("a file that passed through unseen and went on leaves the path as the device last saw it", () => {
  assert.equal(continuesF(shape()), true);
});

test("near miss: the device read the file that passed through", () => {
  assert.equal(continuesF(shape({ readThere: true })), false);
});

test("near miss: the device took the first file's delete in", () => {
  assert.equal(continuesF(shape({ deleteQueued: true })), false);
});
