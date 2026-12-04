/**
 * Decision F2 with a create queued before the crash (seed 1938, device A). The user moves file K to
 * M; the device never takes the move in, but finds the file at M and durably queues it there as a
 * create, then crashes (`ghost-create-queued-before-unobserved-move-judged`). While it is down the
 * user deletes that file and moves another synced file onto M. For the device M is the create's
 * file, so it sends the moved file's bytes as an edit of that create. Still a file of its own: no
 * create was queued, and the create's file still stands at M.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { A, C1, C3, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const M = path("inbox.md");
const Q = path("notes/b.md");
const FB = file("FB");
const G = file("G");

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

const clauses = (w: World): string[] => w.ledger.identity.findings.map((f) => f.clause);

function shape(queuesCreate: boolean, deletes = true): World {
  const w = new World();
  w.commit({ op: "OB", rev: "RB", kind: "create", hash: C3, file: FB, path: Q });
  w.ledger.recordSeedFile({ device: A, path: Q, contentHash: C3 });
  move(w, P, M);
  if (queuesCreate) {
    w.ledger.recordVaultRead({ device: A, path: M, contentHash: C1 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C1,
      target: { path: M },
    });
  }
  crash(w);
  if (deletes) w.ledger.recordUserDelete({ device: A, path: M, localHash: C1 });
  move(w, Q, deletes ? M : path("notes/else.md"));
  restart(w);
  return w;
}

test("the moved file is folded into the create's file, and its edit of that create traces", () => {
  const w = shape(true);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: M,
    base: null,
    contentHash: C1,
  });
  w.commit({ op: "OC", rev: "RC", kind: "create", hash: C1, file: G, path: M });
  w.ledger.recordVaultRead({ device: A, path: M, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: M,
    base: rev("RC"),
    contentHash: C3,
  });
  assert.deepEqual(clauses(w), []);
  assert.equal(w.ledger.identity.occupant(A, M)?.logical, w.ledger.identity.linkOf(G));
});

const folded = (w: World): boolean => {
  const there = w.ledger.identity.occupant(A, M);
  return there !== null && w.ledger.identity.movedOntoFrom(there.version) !== null;
};

test("near miss: with no create queued the moved file stays a file of its own", () => {
  assert.equal(folded(shape(false)), false);
});

test("near miss: the create's file still stands there and the other file is moved elsewhere", () => {
  assert.equal(folded(shape(true, false)), false);
});
