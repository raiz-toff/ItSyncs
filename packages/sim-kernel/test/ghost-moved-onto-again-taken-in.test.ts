/**
 * Decision F, same path (seed 2955, device B). The user once moved file F onto X in a move the
 * device never took in; later the user moves F onto X again and the device takes that move in, so
 * it binds X to F. While it is down the user moves F away and saves a new file at X. That file
 * continues F, and the device sends it as an edit of F. Still separate: the later move was never
 * taken in either, so the device never bound X to F.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { A, C2, F, P, path, World } from "./invariant-fixtures.js";

const X = path("inbox.md");
const AWAY = path("daily/b.md");
const THIRD = path("notes/third.md");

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

function shape(takenIn: boolean): World {
  const w = new World();
  // Down, the user moves F to X and back to P: the device never knew F at X.
  crash(w);
  move(w, P, X);
  move(w, X, P);
  restart(w);
  // Up, the user moves F on to a third path, which the device takes in, and then to X.
  move(w, P, THIRD);
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  move(w, THIRD, X);
  if (takenIn) {
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  }
  crash(w);
  move(w, X, AWAY);
  restart(w);
  crash(w);
  save(w, X, C2);
  restart(w);
  return w;
}

const continuesF = (w: World): boolean =>
  w.ledger.identity.occupant(A, X)?.logical === w.ledger.identity.linkOf(F);

test("the last move onto the path was taken in, so a save there continues the file", () => {
  assert.equal(continuesF(shape(true)), true);
});

test("near miss: the last move onto the path was never taken in either", () => {
  assert.equal(continuesF(shape(false)), false);
});
