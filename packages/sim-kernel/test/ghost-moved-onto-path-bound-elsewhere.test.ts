/**
 * Owner decision F2 (FR-119) and where the device binds the file that left, in the ledger.
 *
 * Seed 2475: the user takes F from P while device A is down. After the restart a response tells A
 * that F is now at X, so A binds F there. The user then moves another synced file onto P, unseen.
 * That file does not continue F: A sends a create at P, the new file's own. Without the response A
 * still binds F at P and the file continues F, so a create there stays reported.
 *
 * Seed 1895 (decision BD, FR-125): A sent the user's file found over a started write of F as a
 * conflict copy of F and has written nothing of F since, so its binding of F is never held. A reports
 * F as returned at P, where the user moved another file, and sends a create for it. Still reported:
 * with no conflict copy of F, with a write of F's content since, and with no queued create.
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
  sendCreate,
  userMove,
  webChange,
} from "./history-kit.js";
import { A, C1, C2, C3, F, file, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/b.md");
const X = path("daily/c.md");
const G = file("G");
const H = file("H");
const K = file("K");

/** A holds server file H at Q. */
function holdsH(w: World): void {
  webChange(w, "RH", "create", H, Q, C2);
  delivered(w, "RH", "create", H, Q);
  w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: C2 });
}

function createsAtP(w: World, queued = true): World {
  read(w, P, C2);
  if (queued) queue(w, "OC", { path: P }, C2);
  sendCreate(w, "OC", P, C2);
  commitsNew(w, "OC", P, C2, G);
  return w;
}

describe("seed 2475: a response told the device that the file that left is elsewhere", () => {
  function world(told: boolean): World {
    const w = new World();
    holdsH(w);
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    restart(w);
    webChange(w, "RM", "move", F, X);
    if (told) delivered(w, "RM", "move", F, X);
    crash(w);
    userMove(w, Q, P);
    restart(w);
    return createsAtP(w);
  }

  test("the file moved onto the path is a new file", () => {
    const w = world(true);
    assert.deepEqual(clauses(w), []);
    assert.ok(!inFamily(w, F, G));
    assert.ok(inFamily(w, H, G));
  });

  test("still reported: nothing told the device, so the moved file continues the one that left", () => {
    assert.ok(clauses(world(false)).includes(REPORTED));
  });
});

describe("seed 1895: the file moved onto the path of a file the device never held since its conflict copy", () => {
  function world(options: { copied?: boolean; written?: boolean; queued?: boolean } = {}): World {
    const w = new World();
    holdsH(w);
    save(w, P, C3, C1);
    if (options.copied ?? true) {
      w.sendConflictCopy(A, "OK", C3, rev("R1"));
      commitsCopy(w, "OK", path("notes/a-copy.md"), C3, K, F);
    }
    if (options.written) w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    restart(w);
    crash(w);
    userMove(w, Q, P);
    restart(w);
    const owner = w.ledger.identity.linkOf(F);
    assert.ok(owner !== null);
    // The device's startup scan ends its missing item for F at P.
    w.ledger.identity.foldReturned(A, owner, P, w.ledger.stamp());
    assert.equal(w.ledger.identity.occupant(A, P)?.logical, owner);
    return createsAtP(w, options.queued ?? true);
  }

  test("the create continues the logical file", () => {
    const w = world();
    assert.deepEqual(clauses(w), []);
    assert.ok(inFamily(w, F, G));
    assert.equal(w.ledger.identity.occupant(A, P)?.logical, w.ledger.identity.linkOf(G));
  });

  for (const [why, options] of [
    ["the device sent no conflict copy of the file", { copied: false }],
    ["the device wrote the file's content since", { written: true }],
    ["the device queued no create there", { queued: false }],
  ] as const) {
    test(`still reported: ${why}`, () => {
      assert.ok(clauses(world(options)).includes(REPORTED));
    });
  }
});
