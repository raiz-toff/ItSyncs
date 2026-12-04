/**
 * INV-7 `latest-at-quiescence` (seed 920 at 225 actions): a folder or file move the server refused
 * leaves the file bound at its own path, and the user's later save there is withheld (decision AM,
 * FR-044: a refused file's saves are held and the user is shown the blocked item). The ledger's
 * cause carries the wire target, not the path the file keeps. The save is kept for a recorded cause
 * when the cause names a file and the device keeps that file bound at the local path.
 *
 * Still reported: a cause naming a file bound at another path, a cause naming no file at another
 * path, other bytes in the local file, and a refusal that has ended.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv7 } from "#src/invariants/device.js";
import { A, C1, C2, C3, F, file, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("notes/moved.md");
const OTHER = path("notes/other.md");

/** A asked to move F from P to Q; the server refused; the user saved C2 at P. */
function refusedThenSaved(w: World): void {
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: F,
    path: Q,
    base: R1,
    contentHash: null,
  });
  w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
}

const latest = (w: World) =>
  checkInv7(w.state, w.ledger).filter(
    (f) => f.clause === "latest-at-quiescence" && f.message.includes(C2),
  );

function keep(w: World, at: typeof P, bound: typeof P, hash = C2): void {
  w.dev(A).files = [{ path: at, contentHash: hash }];
  w.dev(A).bindings = [{ file: F, path: bound, baseHash: C1 }];
}

describe("INV-7: a refused file's save is kept where the file stays bound", () => {
  test("accepted: the cause names F and F is bound at the local path", () => {
    const w = new World();
    refusedThenSaved(w);
    keep(w, P, P);
    assert.deepEqual(latest(w), []);
  });
});

describe("INV-7: still reported", () => {
  test("the cause's file is bound at another path than the local file", () => {
    const w = new World();
    refusedThenSaved(w);
    keep(w, P, OTHER);
    assert.equal(latest(w).length, 1);
  });

  test("the cause's file has no binding", () => {
    const w = new World();
    refusedThenSaved(w);
    keep(w, P, P);
    w.dev(A).bindings = [];
    assert.equal(latest(w).length, 1);
  });

  test("another file is bound at the local path", () => {
    const w = new World();
    refusedThenSaved(w);
    keep(w, P, P);
    w.dev(A).bindings = [{ file: file("G"), path: P, baseHash: C1 }];
    assert.equal(latest(w).length, 1);
  });

  test("the local file holds other bytes", () => {
    const w = new World();
    refusedThenSaved(w);
    keep(w, P, P, C3);
    assert.equal(latest(w).length, 1);
  });

  test("the refusal has ended", () => {
    const w = new World();
    refusedThenSaved(w);
    keep(w, P, P);
    for (const cause of w.ledger.log.causes) w.ledger.endCause(cause);
    assert.equal(latest(w).length, 1);
  });
});
