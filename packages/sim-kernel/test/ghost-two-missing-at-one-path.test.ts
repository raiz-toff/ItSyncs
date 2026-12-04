/**
 * Decision F2 with two files missing at one path (seed 1193, device A). The device durably reports
 * files F and G missing, both bound at P. While it is down the user moves a file it never knew onto
 * P. Its startup scan takes that file for one of them returning, and its commit says which
 * (`foldReturned`): the ledger must not decide it from which left last. Still decided at the
 * restart when one file alone is missing there, and with no such commit the file stays its own.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, C3, F, file, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const NEW = path("daily/a.md");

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

/** F leaves P unseen, then G is written at P and leaves it unseen too. */
function shape(bothMissing: boolean): World {
  const w = new World();
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  crash(w);
  restart(w);
  w.commit({ op: "OD", rev: "R2", kind: "move", hash: C1, path: path("archive/f.md") });
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C3, file: G, path: P });
  w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  crash(w);
  restart(w);
  if (bothMissing) w.ledger.noteMissingItem(A, F, P);
  w.ledger.noteMissingItem(A, G, P);
  crash(w);
  save(w, NEW, C2);
  move(w, NEW, P);
  restart(w);
  return w;
}

const at = (w: World) => w.ledger.identity.occupant(A, P)?.logical;

test("the file moved onto the path is the one whose missing item the device ended", () => {
  const w = shape(true);
  assert.notEqual(at(w), w.ledger.identity.linkOf(G), "not decided before the device's commit");
  assert.equal(w.ledger.noteMissingFileReturned(A, F), true);
  assert.equal(at(w), w.ledger.identity.linkOf(F));
});

test("the same for the other of the two", () => {
  const w = shape(true);
  assert.equal(w.ledger.noteMissingFileReturned(A, G), true);
  assert.equal(at(w), w.ledger.identity.linkOf(G));
});

test("with no commit that ends an item, the moved file is a file of its own", () => {
  const w = shape(true);
  assert.notEqual(at(w), w.ledger.identity.linkOf(F));
  assert.notEqual(at(w), w.ledger.identity.linkOf(G));
});

test("near miss: one file alone missing there is continued at the restart, as before", () => {
  const w = shape(false);
  assert.equal(at(w), w.ledger.identity.linkOf(G));
});
