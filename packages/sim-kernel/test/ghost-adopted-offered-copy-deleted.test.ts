/**
 * FR-073 with FR-030 (user-choices seed 1029, device B): a cold-start offer of the user's file was
 * answered with a conflict copy, the device moved that local file to the copy's path itself, and the
 * user then deleted it there. The device sends the delete of the copy. The ledger (G4), the INV-3
 * trace and INV-11 trace it to that user delete, though the ledger keeps the local file under the
 * logical file it was saved in.
 *
 * Still reported: no user delete, one at another path, one before the device's move, a move the
 * device never made, a move of other bytes, and a delete of another local file saved at the path.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkInv11 } from "#src/invariants/device.js";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, C1, C2, C4, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const COPY = path("notes/a-copy.md");
const Q = path("notes/q.md");

interface Shape {
  readonly movesTo?: typeof COPY | null;
  readonly movedBytes?: typeof C2;
  readonly moveFirst?: boolean;
  /** Where the user deletes a file, or null for no delete. */
  readonly deletedAt?: typeof COPY | null;
  /** The user deletes before the device moves the file. */
  readonly deleteFirst?: boolean;
  /** The user moves the copy away and starts another file at its path before deleting there. */
  readonly other?: boolean;
}

function run(shape: Shape): string[] {
  const w = new World();
  const move = (): void => {
    const toPath = shape.movesTo === undefined ? COPY : shape.movesTo;
    if (toPath === null) return;
    const contentHash = shape.movedBytes ?? C2;
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath, contentHash });
  };
  const remove = (): void => {
    const at = shape.deletedAt === undefined ? COPY : shape.deletedAt;
    if (at === null) return;
    w.ledger.recordUserDelete({ device: A, path: at, localHash: C2 });
  };
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OO"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OO", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OO", "reconcile-offer", "conflict-copy", {
    path: P,
    hash: C2,
    revisions: [rev("RG")],
  });
  if (shape.moveFirst === true) move();
  w.acknowledge(A, "OO", "conflict-copy", rev("RG"), C2);
  if (shape.moveFirst !== true) {
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    if (shape.deleteFirst === true) remove();
    move();
  }
  if (shape.other === true) {
    w.ledger.recordUserMove({
      device: A,
      fromPath: COPY,
      toPath: Q,
      leavesSyncedSet: false,
      localHash: null,
    });
    w.ledger.recordUserSave({
      device: A,
      path: COPY,
      contentHash: C4,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  }
  if (shape.deleteFirst !== true) remove();
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O5"),
    kind: "delete",
    file: G,
    path: COPY,
    base: rev("RG"),
    contentHash: null,
  });
  w.commit({
    op: "O5",
    rev: "RD",
    kind: "delete",
    hash: C2,
    file: G,
    path: COPY,
    state: "deleted",
  });
  w.decide(A, "O5", "delete", "committed", {
    base: rev("RG"),
    file: G,
    path: COPY,
    revisions: [rev("RD")],
  });
  const about = (message: string): boolean => /RD|O5/.test(message);
  return [
    ...w.ledger.identity.findings,
    ...checkInv3(w.state, w.ledger).filter((f) => about(f.message)),
    ...checkInv11(w.state, w.ledger).filter((f) => about(f.message)),
  ].map((f) => f.clause);
}

test("seed 1029: the user deletes the copy its own offer became, where the device moved it", () => {
  assert.deepEqual(run({}), []);
});

const reported = ["G4:unrequested-delete", "untraced-delete", "unknown-derivation"];

test("near miss: no user delete, or one at another path", () => {
  assert.deepEqual(run({ deletedAt: null }), reported);
  assert.deepEqual(run({ deletedAt: Q }), reported);
});

test("near miss: the user deleted before the device's own move", () => {
  assert.deepEqual(run({ deleteFirst: true }), reported);
});

test("near miss: the device never moved the file, or moved it elsewhere", () => {
  assert.deepEqual(run({ movesTo: null }), reported);
  assert.deepEqual(run({ movesTo: Q }), reported);
});

test("near miss: the move took other bytes, or came before the answer", () => {
  assert.deepEqual(run({ movedBytes: C4 }), reported);
  assert.deepEqual(run({ moveFirst: true }), reported);
});

test("near miss: the user deleted another file they had started at the copy's path", () => {
  assert.deepEqual(run({ other: true }), reported);
});
