/**
 * FR-068 in the ledger: a cold-start reconcile offers queued work whose file is gone from where the
 * work was made, or that was sent once and never answered.
 *
 * - Decision AB as it stands for a delete (seed 709), for a move (seeds 3254, 4582, 5019): the user
 *   moved the file while the device ran, a crash discarded the rename, and the restarted device
 *   reported the file missing where the move took it from.
 * - Seed 5431: queued work of a missing file offered where a pulled move took its binding, after a
 *   delete made while the device was down.
 * - Seed 4896: work the user saved over what an earlier offer put on the server at that path.
 * - Seeds 5526, 5676, 4549: an edit sent once and never answered, offered where its file was given.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  clauses,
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
import { A, C1, C2, C3, F, file, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/b.md");
const Y = path("daily/c.md");
const Z = path("daily/z.md");
const G = file("G");

/** A queues its save of F at P. */
function queued(): World {
  const w = new World();
  save(w, P, C2, C1);
  read(w, P, C2);
  queue(w, "OE", { file: F }, C2);
  return w;
}

function offered(w: World, at = P, hash = C2): World {
  w.ledger.recordReconcileStarted(A);
  sendOffer(w, "O2", at, hash, true);
  commitsNew(w, "O2", at, hash, G);
  return w;
}

describe("seeds 3254, 4582, 5019: the rename was lost to a crash", () => {
  function world(reportedAt: typeof P | null, lost = true): World {
    const w = queued();
    userMove(w, P, Q);
    if (!lost) {
      w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
    }
    crash(w);
    restart(w);
    if (reportedAt !== null) w.ledger.noteMissingItem(A, F, reportedAt);
    webChange(w, "RM", "move", F, Y);
    return offered(w);
  }

  test("the second file is explained", () => {
    const w = world(P);
    assert.deepEqual(clauses(w), []);
    assert.ok(inFamily(w, F, G));
  });

  test("still reported: the device did not report the file missing", () => {
    assert.ok(clauses(world(null)).includes(REPORTED));
  });

  test("still reported: it reported it missing at another path", () => {
    assert.ok(clauses(world(Z)).includes(REPORTED));
  });

  test("still reported: the device had queued the move", () => {
    assert.ok(clauses(world(P, false)).includes(REPORTED));
  });
});

describe("seed 5431: deleted while the device was down, and the binding followed a pulled move", () => {
  function world(down: boolean, at = Y, told = true): World {
    const w = queued();
    if (down) crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    if (down) restart(w);
    webChange(w, "RM", "move", F, Y);
    if (told) delivered(w, "RM", "move", F, Y);
    webChange(w, "RD", "delete", F, Y);
    // The user's new file at the old path, which the ledger takes to continue the one that left.
    save(w, P, C3, null);
    userMove(w, P, Q);
    return offered(w, at);
  }

  test("the offer at the path the pulled move gave is explained", () => {
    assert.deepEqual(clauses(world(true)), []);
  });

  test("still reported: an offer at a path no response gave", () => {
    assert.ok(clauses(world(true, Z)).length > 0);
  });

  test("still reported: no response gave the device the move", () => {
    assert.ok(clauses(world(true, Y, false)).length > 0);
  });
});

describe("seed 4896: work saved over what an earlier offer put on the server there", () => {
  function world(later: boolean): World {
    const w = new World();
    save(w, Z, C2, null);
    read(w, Z, C2);
    queue(w, "OC", { path: Z }, C2);
    w.ledger.recordReconcileStarted(A);
    sendOffer(w, "O1", Z, C2, true);
    commitsNew(w, "O1", Z, C2, file("M"));
    w.ledger.recordReconcileFinished(A);
    if (later) {
      save(w, Z, C3, C2);
      read(w, Z, C3);
      queue(w, "OE", { file: file("M") }, C3);
    }
    crash(w);
    userMove(w, Z, Q);
    restart(w);
    webChange(w, "RM", "move", file("M"), Y);
    return offered(w, Z, later ? C3 : C2);
  }

  test("the later save's offer is explained", () => {
    assert.deepEqual(clauses(world(true)), []);
  });

  test("still reported: the same work offered there a second time", () => {
    assert.ok(clauses(world(false)).includes(REPORTED));
  });
});

describe("seeds 4549, 5526, 5676: an edit sent once and never answered", () => {
  interface Options {
    readonly sent?: boolean;
    readonly answered?: boolean;
    readonly at?: typeof P;
  }
  function world(options: Options = {}): World {
    const w = queued();
    webChange(w, "RM", "move", F, Y);
    delivered(w, "RM", "move", F, Y);
    if (options.sent ?? true) sendEdit(w, "OE", F, C2);
    if (options.answered) {
      w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C2, path: Y });
      w.acknowledge(A, "OE", "committed", rev("RE"), C2);
    }
    // The ledger has the file at a third path by then.
    userMove(w, P, Q);
    w.ledger.recordReconcileStarted(A);
    sendOffer(w, "O2", options.at ?? Y, C2, true);
    return w;
  }

  test("the offer where its file was given has provenance", () => {
    assert.deepEqual(clauses(world()), []);
  });

  for (const [why, options] of [
    ["the edit was never sent", { sent: false }],
    ["the edit was answered", { answered: true }],
    ["the path is not one the file was given at", { at: Z }],
  ] as const) {
    test(`still reported: ${why}`, () => {
      assert.ok(clauses(world(options)).includes("G4:no-provenance"));
    });
  }
});
