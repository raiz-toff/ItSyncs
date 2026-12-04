/**
 * Owner decision F, same path, for a file moved onto the path after a file whose whole life fell
 * while the device was down (seed 335 crash-heavy at 255 actions, device C). Device A binds path
 * P to server file F and goes down. While it is down the user moves F away (or deletes it), saves
 * a new file M at P and deletes M, then saves another new file Z elsewhere and moves Z onto P. A
 * took in none of it and never knew M: no read returned M's bytes and M has no server file. After
 * the restart A finds other bytes at the path it binds to F and sends them as an edit of F
 * (FR-119, FR-130: "deleted and saved again while the app was not running"). Z continues F, the
 * file A knows at P, not M: as a file saved at P would (`ghost-unseen-life-vacancy`, seed 25), so
 * the edit traces to the user's save. The same holds when M left P by a move and is still on the
 * device elsewhere, and when Z is a file A had already taken in, with a queued create of its own
 * (decision F2; seed 255 crash-heavy at full length, device A), and when M was itself moved onto P
 * and taken away again, all unseen (seed 975 crash-heavy at full length, device C).
 *
 * Still reported: the same edit when a read on the device returned M's bytes (A knew M), when the
 * device took in F's leaving (it queued the move or delete), when the device took in Z's move
 * onto P (it queued an operation for it), and when Z is moved onto P while A is up and reports F
 * missing there (decision AA: a new file).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, C3, F, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("archive/q.md");
const R = path("notes/r.md");
const S = path("notes/s.md");
const T = path("notes/t.md");

function save(w: World, at: VaultPath, hash: ContentHash) {
  return w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

interface Shape {
  /** How F leaves P while the device is down. */
  readonly leaves: "move" | "delete";
  /** The device durably queued F's move or delete, so it took the leaving in. */
  readonly leavingQueued?: boolean;
  /** A read on the device returned M's bytes at P before M was deleted. */
  readonly readMiddle?: boolean;
  /** The device durably queued the move of Z onto P, so it took that move in. */
  readonly arrivalQueued?: boolean;
  /** Z is moved onto P only after the restart, while A reports F missing at P. */
  readonly movedWhileMissing?: boolean;
  /** How M leaves P: deleted (the default), or moved away to stay elsewhere on the device. */
  readonly middleLeaves?: "delete" | "move";
  /** A durably queued Z's create before it went down (decision F2's synced file). */
  readonly synced?: boolean;
  /** M is saved elsewhere and moved onto P, instead of saved at P. */
  readonly middleMovedIn?: boolean;
  /** The device durably queued the delete of M at P, so it knew M there. */
  readonly middleDeleteQueued?: boolean;
}

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function shape(opts: Shape): World {
  const w = new World();
  const { ledger } = w;
  if (opts.synced) {
    save(w, R, C3);
    ledger.recordVaultRead({ device: A, path: R, contentHash: C3 });
    ledger.recordEditRecorded({
      device: A,
      operationId: op("OZ"),
      contentHash: C3,
      target: { path: R },
    });
  }
  crash(w);
  if (opts.leaves === "move") {
    ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    ledger.recordUserDelete({ device: A, path: Q, localHash: C1 });
  } else {
    ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  }
  if (opts.leavingQueued) {
    ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: opts.leaves });
  }
  if (opts.middleMovedIn) {
    save(w, T, C2);
    if (opts.middleDeleteQueued) {
      ledger.recordVaultRead({ device: A, path: T, contentHash: C2 });
      ledger.recordEditRecorded({
        device: A,
        operationId: op("OM"),
        contentHash: C2,
        target: { path: T },
      });
    }
    ledger.recordUserMove({ device: A, fromPath: T, toPath: P, leavesSyncedSet: false });
  } else save(w, P, C2);
  if (opts.readMiddle) ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  if (opts.middleLeaves === "move") {
    ledger.recordUserMove({ device: A, fromPath: P, toPath: S, leavesSyncedSet: false });
  } else ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  if (opts.middleDeleteQueued) {
    ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OM")],
      kind: "delete",
    });
  }
  if (!opts.synced) save(w, R, C3);
  if (opts.movedWhileMissing) {
    restart(w);
    ledger.noteMissingItem(A, F, P);
  }
  ledger.recordUserMove({ device: A, fromPath: R, toPath: P, leavesSyncedSet: false });
  if (opts.arrivalQueued && opts.synced) {
    ledger.recordPathOperationQueued({ device: A, files: [], queued: [op("OZ")], kind: "move" });
  } else if (opts.arrivalQueued) {
    ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
    ledger.recordEditRecorded({
      device: A,
      operationId: op("OZ"),
      contentHash: C3,
      target: { path: P },
    });
  }
  if (!opts.movedWhileMissing) restart(w);
  ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C3,
    target: { file: F },
  });
  ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: null,
    base: R1,
    contentHash: C3,
  });
  return w;
}

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => `${finding.invariant} ${finding.clause}`);
}

function editVersion(w: World) {
  return w.ledger.log.editsRecorded.find((e) => e.operationId === op("OE"))?.version ?? null;
}

function assertContinuesF(w: World): void {
  assert.deepEqual(clauses(w), []);
  const version = editVersion(w);
  assert.notEqual(version, null);
  const { identity } = w.ledger;
  const held = identity.occupant(A, P);
  assert.equal(version?.version, held?.version, "the edit holds the file now at P");
  assert.equal(held?.logical, identity.linkOf(F), "which continues F");
}

describe("decision F: a file moved onto a path continues the file the device binds there, past an unseen life", () => {
  test("seed 335 shape: F moved away and deleted, M saved and deleted, Z moved in; Z's edit of F traces", () => {
    assertContinuesF(shape({ leaves: "move" }));
  });

  test("the same with F deleted at the path", () => {
    assertContinuesF(shape({ leaves: "delete" }));
  });

  test("the same when M left the path by a move and is still on the device", () => {
    assertContinuesF(shape({ leaves: "delete", middleLeaves: "move" }));
  });

  test("seed 255 shape: Z has a queued create of its own, M moved away; Z's edit of F traces", () => {
    assertContinuesF(shape({ leaves: "delete", middleLeaves: "move", synced: true }));
    assertContinuesF(shape({ leaves: "move", synced: true }));
  });

  test("seed 975 shape: M was moved onto the path and deleted there, unseen; Z's edit of F traces", () => {
    assertContinuesF(shape({ leaves: "delete", middleMovedIn: true }));
    assertContinuesF(shape({ leaves: "move", middleMovedIn: true, middleLeaves: "move" }));
    assertContinuesF(shape({ leaves: "delete", middleMovedIn: true, synced: true }));
  });

  test("still reported: M was moved onto the path and the device read it there or queued its delete", () => {
    for (const near of [{ readMiddle: true }, { middleDeleteQueued: true }]) {
      for (const synced of [false, true]) {
        const w = shape({ leaves: "delete", middleMovedIn: true, synced, ...near });
        assert.equal(editVersion(w), null);
        assert.deepEqual(clauses(w), ["INV-7 G3:conflicting-link"]);
      }
    }
  });

  test("still reported: a read on the device returned the middle file's bytes at the path", () => {
    const w = shape({ leaves: "delete", readMiddle: true });
    assert.equal(editVersion(w), null);
    assert.deepEqual(clauses(w), ["INV-7 G3:conflicting-link"]);
  });

  test("still reported: the device queued F's move or delete, so nothing at the path continues F", () => {
    for (const leaves of ["move", "delete"] as const) {
      const w = shape({ leaves, leavingQueued: true });
      assert.equal(editVersion(w), null);
      assert.deepEqual(clauses(w), ["INV-7 G3:conflicting-link"]);
    }
  });

  test("still reported: the device took in the move of Z onto the path (it queued Z's create)", () => {
    const w = shape({ leaves: "delete", arrivalQueued: true });
    assert.equal(editVersion(w), null);
    assert.deepEqual(clauses(w), ["INV-7 G3:conflicting-link"]);
  });

  test("still reported, with a queued create for Z: the middle file was read, F's leaving or Z's move was taken in", () => {
    for (const near of [{ readMiddle: true }, { leavingQueued: true }, { arrivalQueued: true }]) {
      const w = shape({ leaves: "delete", middleLeaves: "move", synced: true, ...near });
      assert.equal(editVersion(w), null);
      assert.deepEqual(clauses(w), ["INV-7 G3:conflicting-link"]);
    }
  });

  test("still reported: Z moved onto the path while the device is up and reports F missing there", () => {
    const w = shape({ leaves: "delete", movedWhileMissing: true });
    assert.equal(editVersion(w), null);
    assert.deepEqual(clauses(w), ["INV-7 G3:conflicting-link"]);
  });
});
