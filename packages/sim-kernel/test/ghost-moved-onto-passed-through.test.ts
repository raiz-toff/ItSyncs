/**
 * Owner decision F (2026-11-22, no rename detection), seed 148 (high-sequence, 90 actions, device
 * A). While A is down the user moves the synced file F from P to Q and on to R, saves a new file B
 * that A never takes in, and moves B onto Q. A never knew F at Q: it still binds F at P. So at its
 * startup scan Q is a path it knows nothing of, and the file there is a new file: A sends a create,
 * which starts a new server file (FR-045). A records F missing at P and sends the file at R as a
 * create too.
 *
 * The same-path rule for a move (`foldUnsyncedMovedOntoVacated`, and F2's `foldMovedOntoVacated`
 * for a synced B) folds B into the file that left the path only when the device knew that file
 * there. A file that reached the path by a move the device never took in was never bound there,
 * as the rule for a save already says (`#reachedUnobserved`).
 *
 * Still reported: the same create when the device was up and took the user's move in (it must send
 * a move); a create of bytes the user never had at the path; a create while the device holds the
 * file bound at that same path. And B moved onto P itself, where A does bind F, still continues F.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, FileId, VaultPath } from "@obsidockd/protocol";
import {
  A,
  assertFinding,
  C1,
  C3,
  C4,
  F,
  file,
  op,
  P,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("notes/q.md");
const R = path("archive/r.md");
const X = path("daily/b.md");
const G = file("G");
const H = file("H");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

function move(w: World, fromPath: VaultPath, toPath: VaultPath): void {
  w.ledger.recordUserMove({ device: A, fromPath, toPath, leavesSyncedSet: false });
}

function newFileAt(w: World, at: VaultPath, hash: ContentHash = C4): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** A reads the file at `at` and sends it as a create, which commits as a new server file. */
function createFromA(
  w: World,
  at: VaultPath,
  hash: ContentHash,
  as: FileId,
  id: string,
  read = true,
): void {
  if (read) w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op(id),
    contentHash: hash,
    target: { path: at },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
  });
  w.commit({ op: id, rev: `R-${id}`, kind: "create", hash, file: as, path: at });
  w.decide(A, id, "create", "committed", {
    file: as,
    path: at,
    hash,
    revisions: [rev(`R-${id}`)],
  });
  w.acknowledge(A, id, "committed", rev(`R-${id}`), hash);
}

describe("decision F: a file moved onto a path another file only passed through unseen", () => {
  test("seed 148: its create starts a new server file of its own", () => {
    const w = new World();
    crash(w);
    move(w, P, Q);
    move(w, Q, R);
    newFileAt(w, X);
    move(w, X, Q);
    restart(w);
    createFromA(w, R, C1, G, "OR");
    createFromA(w, Q, C4, H, "OQ");
    assert.deepEqual(w.ledger.identity.findings, [], "both creates are explained");
    const identity = w.ledger.identity;
    assert.notEqual(identity.linkOf(H), identity.linkOf(F), "B is not F");
    assert.notEqual(identity.linkOf(H), identity.linkOf(G));
    assert.deepEqual(
      [...identity.familyOf(identity.linkOf(F) as never)].sort(),
      [F, G].sort(),
      "the moved file's new server file is in F's family; B's is not",
    );
  });

  test("the same when B has a queued create of its own (decision F2's synced file)", () => {
    const w = new World();
    newFileAt(w, X);
    w.ledger.recordVaultRead({ device: A, path: X, contentHash: C4 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OX"),
      contentHash: C4,
      target: { path: X },
    });
    crash(w);
    move(w, P, Q);
    move(w, Q, R);
    move(w, X, Q);
    restart(w);
    const atQ = w.ledger.identity.occupant(A, Q);
    assert.ok(atQ !== null);
    assert.notEqual(atQ.logical, w.ledger.identity.linkOf(F), "the file at Q is not F");
  });

  test("near miss: B moved onto P itself, where the device binds F, still continues F", () => {
    const w = new World();
    crash(w);
    move(w, P, R);
    newFileAt(w, X);
    move(w, X, P);
    restart(w);
    const atP = w.ledger.identity.occupant(A, P);
    assert.ok(atP !== null);
    assert.equal(atP.logical, w.ledger.identity.linkOf(F), "the device sends it as an edit of F");
  });
});

describe("still reported", () => {
  test("the device was up and took the user's move in: a create where it must send a move", () => {
    const w = new World();
    move(w, P, Q);
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
    createFromA(w, Q, C1, G, "OQ");
    assertFinding(
      w.ledger.identity.findings,
      "INV-2",
      "G5:unexplained-revision",
      /already has server file/,
    );
  });

  test("the same after a crash and restart, for the move was taken in", () => {
    const w = new World();
    move(w, P, Q);
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
    crash(w);
    restart(w);
    createFromA(w, Q, C1, G, "OQ");
    assertFinding(
      w.ledger.identity.findings,
      "INV-2",
      "G5:unexplained-revision",
      /already has server file/,
    );
  });

  test("a create at that path of bytes the user never had there", () => {
    const w = new World();
    crash(w);
    move(w, P, Q);
    move(w, Q, R);
    newFileAt(w, X);
    move(w, X, Q);
    restart(w);
    createFromA(w, Q, C3, H, "OQ", false);
    assert.notDeepEqual(w.ledger.identity.findings, []);
    assert.ok(
      w.ledger.identity.findings.some((f) => /no provenance|never read|no read/.test(f.message)),
      JSON.stringify(w.ledger.identity.findings),
    );
  });

  test("a create while the device holds the file bound at that same path", () => {
    const w = new World();
    crash(w);
    restart(w);
    createFromA(w, P, C1, G, "OP");
    assertFinding(
      w.ledger.identity.findings,
      "INV-2",
      "G5:unexplained-revision",
      /already has server file/,
    );
  });
});
