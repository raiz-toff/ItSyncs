/**
 * FR-068 under decisions P, AB and J in the ledger (seeds 1071, 1101, 1593, 1795, 1802, 2000, 2148,
 * 2279, 2382; at an adopted conflict copy's path 1890, 2048).
 *
 * Device A holds a queued save of a file at P. The user moves the file to Q in a move the device
 * queues no move for: while it is down, inside the cold-start reconcile, or out of the synced set.
 * The reconcile offers the queued save at P, where nothing is live any more on the server, and the
 * server commits a second file. The queued content is kept, as it is when the user deleted the file
 * (decision P), and the user's file goes on where the user moved it.
 *
 * Still reported: the same second file when the device queued the move, when the queued save had
 * been acknowledged, when the offer is not of queued work, when the user moved the file before that
 * save or in an earlier reconcile, when the queue item already explained one such file, and at a
 * copy's path the copy is still live at, the device was never given, or with no user move.
 *
 * Seed 2513: the user saved the file at P, moved it to S in a move the device queued, and the
 * device read and queued the save at S. The user then moved the file on to Q inside the reconcile,
 * and the reconcile offered the queued save at S. Still reported: a machine's move to S, a move on
 * to Q that the device queued, and one made before the reconcile while the device ran.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  clauses,
  commitsCopy,
  commitsNew,
  crash,
  delivered,
  inFamily,
  queue,
  REPORTED,
  read,
  restart,
  save,
  sendEdit,
  sendOffer,
  userMove,
  webChange,
} from "./history-kit.js";
import { A, C1, C2, C3, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/b.md");
const Y = path("daily/c.md");
const X = path("notes/a-copy.md");
const G = file("G");
const G2 = file("G2");
const K = file("K");

type How = "down" | "in-reconcile" | "out" | "before-save" | "earlier-reconcile" | "queued-move";

/** A queues its save of F at P, the user moves F to Q, and a reconcile is open. */
function world(how: How): World {
  const w = new World();
  if (how === "before-save") {
    crash(w);
    userMove(w, P, Q);
    userMove(w, Q, P);
    restart(w);
  }
  save(w, P, C2, C1);
  read(w, P, C2);
  queue(w, "OE", { file: F }, C2);
  if (how === "before-save") userMove(w, P, Q);
  if (how === "before-save") {
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  }
  if (how === "earlier-reconcile") {
    w.ledger.recordReconcileStarted(A);
    userMove(w, P, Q);
    w.ledger.recordReconcileFinished(A);
  }
  if (how === "down") {
    crash(w);
    userMove(w, P, Q);
    restart(w);
  }
  if (how === "out") userMove(w, P, Q, true);
  if (how === "queued-move") {
    userMove(w, P, Q);
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  }
  webChange(w, "RM", "move", F, Y);
  w.ledger.recordReconcileStarted(A);
  if (how === "in-reconcile") userMove(w, P, Q);
  return w;
}

function offered(w: World, fromQueue = true, id = "O2", made = G): World {
  sendOffer(w, id, P, C2, fromQueue);
  commitsNew(w, id, P, C2, made);
  return w;
}

describe("queued work offered at the path the user moved the file from, in a move the device never queued", () => {
  for (const how of ["down", "in-reconcile", "out"] as const) {
    test(`the second file is explained: the user's move was ${how}`, () => {
      const w = offered(world(how));
      assert.deepEqual(clauses(w), []);
      assert.ok(inFamily(w, F, G));
      const made = w.ledger.identity.linkOf(G);
      assert.notEqual(made, w.ledger.identity.linkOf(F));
      assert.notEqual(w.ledger.identity.occupant(A, Q)?.logical, made);
    });
  }

  for (const how of ["before-save", "earlier-reconcile", "queued-move"] as const) {
    test(`still reported: ${how}`, () => {
      assert.ok(clauses(offered(world(how))).includes(REPORTED));
    });
  }

  test("still reported: the queued save was acknowledged before", () => {
    const w = world("in-reconcile");
    sendEdit(w, "OE", F, C2);
    w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C2, path: Y });
    w.acknowledge(A, "OE", "committed", rev("RE"), C2);
    assert.ok(clauses(offered(w)).includes(REPORTED));
  });

  test("still reported: the offer is not marked as queued work", () => {
    assert.ok(clauses(offered(world("in-reconcile"), false)).includes(REPORTED));
  });

  test("still reported: a second file from the same queue item", () => {
    const w = offered(world("in-reconcile"));
    offered(w, true, "O3", G2);
    assert.deepEqual(clauses(w), [REPORTED]);
  });
});

describe("queued work of an adopted conflict copy, offered where a response gave the device that copy", () => {
  /**
   * A's save of F went out as conflict copy K at X. The next save of that local file was queued and
   * sent as K's edit, and the user moved the local file away while A was down.
   */
  function copied(gone: boolean, given: boolean, moved = true): World {
    const w = new World();
    save(w, P, C2, C1);
    w.sendConflictCopy(A, "OK", C2, rev("R1"));
    commitsCopy(w, "OK", X, C2, K, F);
    if (given) delivered(w, "R-OK", "conflict-copy", K, X);
    save(w, P, C3, C2);
    read(w, P, C3);
    queue(w, "OE", { file: K }, C3);
    sendEdit(w, "OE", K, C3);
    crash(w);
    if (moved) userMove(w, P, Q);
    restart(w);
    if (gone) webChange(w, "RK", "move", K, Y, C2);
    w.ledger.recordReconcileStarted(A);
    sendOffer(w, "O2", X, C3, true);
    commitsNew(w, "O2", X, C3, G);
    return w;
  }

  test("the second file is explained once the copy left that path", () => {
    const w = copied(true, true);
    assert.deepEqual(clauses(w), []);
    assert.ok(inFamily(w, F, G));
  });

  test("still reported: the copy is still live at the path", () => {
    assert.ok(clauses(copied(false, true)).includes(REPORTED));
  });

  test("still reported: no response gave the device the copy there", () => {
    assert.ok(clauses(copied(true, false)).includes(REPORTED));
  });

  test("still reported: the user never moved the local file", () => {
    assert.ok(clauses(copied(true, true, false)).includes(REPORTED));
  });

  test("seed 2048: the offer carries the version the copy's own queue item holds, not the same bytes of another file", () => {
    const w = new World();
    save(w, P, C2, C1);
    w.sendConflictCopy(A, "OK", C2, rev("R1"));
    commitsCopy(w, "OK", X, C2, K, F);
    delivered(w, "R-OK", "conflict-copy", K, X);
    save(w, P, C3, C2);
    read(w, P, C3);
    queue(w, "OE", { file: K }, C3);
    sendEdit(w, "OE", K, C3);
    crash(w);
    userMove(w, P, Q);
    restart(w);
    // The moved file is a new one, and the device queues its create with the same bytes.
    read(w, Q, C3);
    queue(w, "OQ", { path: Q }, C3);
    webChange(w, "RK", "move", K, Y, C2);
    w.ledger.recordReconcileStarted(A);
    sendOffer(w, "O1", Q, C3, false);
    commitsNew(w, "O1", Q, C3, G2);
    sendOffer(w, "O2", X, C3, true);
    assert.equal(
      w.ledger.sentOperation(op("O2"))?.provenance?.version,
      w.ledger.identity.queuedProvenance(A, op("OE"))?.version,
    );
    commitsNew(w, "O2", X, C3, G);
    assert.deepEqual(clauses(w), []);
  });
});

describe("seed 2513: queued work offered where the user's own queued move had brought the file before it was queued", () => {
  const S = path("notes/s.md");
  type Case = "in-reconcile" | "machine-move" | "move-on-queued" | "before-reconcile";

  function brought(how: Case): World {
    const w = new World();
    const queuedMove = () =>
      w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
    save(w, P, C2, C1);
    if (how === "machine-move") {
      w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: S, contentHash: C2 });
    } else {
      userMove(w, P, S);
      queuedMove();
    }
    read(w, S, C2);
    queue(w, "OE", { file: F }, C2);
    if (how === "before-reconcile") userMove(w, S, Q);
    w.ledger.recordReconcileStarted(A);
    if (how !== "before-reconcile") userMove(w, S, Q);
    if (how === "move-on-queued") queuedMove();
    sendOffer(w, "O2", S, C2, true);
    commitsNew(w, "O2", S, C2, G);
    return w;
  }

  test("the second file is explained", () => {
    const w = brought("in-reconcile");
    assert.deepEqual(clauses(w), []);
    assert.ok(inFamily(w, F, G));
  });

  for (const how of ["machine-move", "move-on-queued", "before-reconcile"] as const) {
    test(`still reported: ${how}`, () => {
      assert.ok(clauses(brought(how)).includes(REPORTED));
    });
  }
});
