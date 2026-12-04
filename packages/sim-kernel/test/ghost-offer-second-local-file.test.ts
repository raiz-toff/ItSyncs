/**
 * Table K row 7 for a second local file of a logical file, in the ledger.
 *
 * Seed 1436: server file F is moved on the server and device A writes its content where it now is,
 * beside the user's own file. The user moves that second file. A reconcile offers it where the user
 * put it, and the server commits a new file there. Still reported: the device itself put it there,
 * and the bytes lying there are not the offered version.
 *
 * Seed 2656 (FR-030, FR-066): A's conflict copy K of the user's save was acknowledged, so A moved
 * the user's file to the copy's path and wrote F's content at the old one. The copy then left that
 * path on the server, and a reconcile offers the user's file where it lies. Still reported: the copy
 * is still live there, and the path is not one a response gave the device for the copy.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  clauses,
  commitsCopy,
  commitsNew,
  delivered,
  inFamily,
  REPORTED,
  read,
  save,
  sendOffer,
  userMove,
  webChange,
} from "./history-kit.js";
import { A, C1, C2, F, file, P, path, rev, World } from "./invariant-fixtures.js";

const X = path("archive/b.md");
const Y = path("notes/b.md");
const G = file("G");
const K = file("K");

describe("seed 1436: the user moved the second local file, which the device had applied from a response", () => {
  function world(by: "user" | "machine"): World {
    const w = new World();
    webChange(w, "RM", "move", F, X);
    delivered(w, "RM", "move", F, X);
    w.ledger.recordLocalWrite({ device: A, path: X, contentHash: C1 });
    if (by === "user") userMove(w, X, Y);
    else w.ledger.recordLocalMove({ device: A, fromPath: X, toPath: Y, contentHash: C1 });
    save(w, P, C2, C1);
    read(w, P, C2);
    w.ledger.recordReconcileStarted(A);
    read(w, Y, C1);
    sendOffer(w, "O2", Y, C1, false);
    commitsNew(w, "O2", Y, C1, G);
    return w;
  }

  test("the offer of it where the user put it is explained, and the local file there is the new one", () => {
    const w = world("user");
    assert.deepEqual(clauses(w), []);
    assert.ok(inFamily(w, F, G));
    assert.equal(w.ledger.identity.occupant(A, Y)?.logical, w.ledger.identity.linkOf(G));
  });

  test("still reported: the device itself moved it there", () => {
    assert.ok(clauses(world("machine")).includes(REPORTED));
  });
});

describe("seed 2656: the user's own save, adopted as a conflict copy that has since left the path", () => {
  function world(gone: boolean, given = true): World {
    const w = new World();
    save(w, P, C2, C1);
    w.sendConflictCopy(A, "OK", C2, rev("R1"));
    commitsCopy(w, "OK", X, C2, K, F);
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C2 });
    if (given) delivered(w, "R-OK", "conflict-copy", K, X);
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    if (gone) webChange(w, "RK", "move", K, Y, C2);
    w.ledger.recordReconcileStarted(A);
    read(w, X, C2);
    webChange(w, "RF", "move", F, path("todo.md"));
    sendOffer(w, "O2", X, C2, false);
    commitsNew(w, "O2", X, C2, G);
    return w;
  }

  test("the offer of it where it lies is explained, and the local file there is the new one", () => {
    const w = world(true);
    assert.deepEqual(clauses(w), []);
    assert.equal(w.ledger.identity.occupant(A, X)?.logical, w.ledger.identity.linkOf(G));
  });

  test("still reported: the copy is still live at the path", () => {
    assert.ok(clauses(world(false)).length > 0);
  });

  test("still reported: no response gave the device the copy there", () => {
    assert.ok(clauses(world(true, false)).length > 0);
  });
});
