/**
 * Decision F2 (FR-119), three ways the device's return of a missing file meets a later fact.
 *
 * Seed 2843, device C: the startup scan found a file at the missing file's path, and the user moved
 * it on before the scan's commit landed. What the scan found is the missing file returning, and the
 * user's move is that file's.
 *
 * Seed 2339, device C: the missing file's local file was last where a reconcile answered it with a
 * conflict copy and the device then wrote a server file over it, so no local file of it stands
 * anywhere on the device, though the ledger's last path for it is there.
 *
 * Seed 2459, device A: after the device's own move and a crash, the device recorded the file missing
 * and the very local file as a create, so what the user did with that create's file later does not
 * keep the missing file from returning.
 *
 * Near misses: a file the check did not find, one moved on again, saved while the device ran, a file
 * still standing elsewhere, and no create or no missing item recorded.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { A, C1, C2, C3, C4, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const Q = path("notes/q.md");
const X = path("notes/x.md");
const G = file("G");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function save(w: World, at: typeof P, hash: typeof C1, over: typeof C1 | null = null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: over,
    priorLocalHash: over,
  });
}

function move(w: World, fromPath: typeof P, toPath: typeof P): void {
  w.ledger.recordUserMove({ device: A, fromPath, toPath, leavesSyncedSet: false });
}

/** F went missing at P while A was down, and the user saved C2 there while A was down again. */
function savedOverMissing(): World {
  const w = new World();
  crash(w);
  move(w, P, X);
  restart(w);
  w.ledger.noteMissingItem(A, F, P);
  crash(w);
  save(w, P, C2);
  restart(w);
  return w;
}

describe("the file the scan found was moved on before the scan's commit (seed 2843)", () => {
  test("it is the missing file returning, and the user's move is that file's", () => {
    const w = savedOverMissing();
    w.ledger.recordVaultHash({ device: A, path: P, contentHash: C2 });
    move(w, P, Q);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), true);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OM"),
      kind: "move",
      file: F,
      path: Q,
      base: R1,
      contentHash: null,
    });
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      [],
    );
    assert.equal(w.ledger.identity.occupant(A, Q)?.logical, w.ledger.identity.linkOf(F));
  });

  test("near miss: the device asked for no hash there after it restarted", () => {
    const w = savedOverMissing();
    move(w, P, Q);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
  });

  test("near miss: the device's last check before the move found the path empty", () => {
    const w = savedOverMissing();
    w.ledger.recordVaultHash({ device: A, path: P, contentHash: null });
    move(w, P, Q);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
  });

  test("near miss: the file was moved on again", () => {
    const w = savedOverMissing();
    w.ledger.recordVaultHash({ device: A, path: P, contentHash: C2 });
    move(w, P, Q);
    move(w, Q, path("notes/z.md"));
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
  });

  test("near miss: the file was saved there while the device ran (decision AA)", () => {
    const w = new World();
    crash(w);
    move(w, P, X);
    restart(w);
    w.ledger.noteMissingItem(A, F, P);
    save(w, P, C2);
    w.ledger.recordVaultHash({ device: A, path: P, contentHash: C2 });
    move(w, P, Q);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
  });
});

describe("the missing file's last local file was written over by the device (seed 2339)", () => {
  function reconciled(writtenOver: boolean): World {
    const w = new World();
    w.ledger.recordReconcileStarted(A);
    move(w, P, X);
    save(w, X, C4, C1);
    if (writtenOver) {
      w.commit({ op: "OG", rev: "RG", kind: "create", hash: C3, file: G, path: X });
      w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: X });
      w.ledger.recordLocalWrite({ device: A, path: X, contentHash: C3 });
    }
    save(w, P, C2);
    w.ledger.recordReconcileFinished(A);
    w.ledger.noteMissingItem(A, F, P);
    crash(w);
    restart(w);
    return w;
  }

  test("the file found at its path is the missing file returning", () => {
    const w = reconciled(true);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), true);
    assert.equal(w.ledger.identity.occupant(A, P)?.logical, w.ledger.identity.linkOf(F));
  });

  test("near miss: the device saw the user's move of the file that is written over there", () => {
    const w = new World();
    w.ledger.recordReconcileStarted(A);
    move(w, P, X);
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C3, file: G, path: X });
    w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: X });
    w.ledger.recordLocalWrite({ device: A, path: X, contentHash: C3 });
    save(w, P, C2);
    w.ledger.recordReconcileFinished(A);
    w.ledger.noteMissingItem(A, F, P);
    crash(w);
    restart(w);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
  });
});

describe("the device recorded the missing file's local file as a create (seed 2459)", () => {
  function recordedApart(options: { missing?: boolean; create?: boolean } = {}): World {
    const { missing = true, create = true } = options;
    const w = new World();
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C1 });
    crash(w);
    save(w, Q, C2, C1);
    restart(w);
    if (missing) w.ledger.noteMissingItem(A, F, P);
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    if (create) {
      w.ledger.recordEditRecorded({
        device: A,
        operationId: op("OC"),
        contentHash: C2,
        target: { path: Q },
      });
    }
    move(w, Q, X);
    w.ledger.recordPathOperationQueued({
      device: A,
      files: create ? [] : [F],
      queued: create ? [op("OC")] : [],
      kind: "move",
    });
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
    save(w, Q, C3);
    restart(w);
    w.ledger.noteMissingItem(A, F, Q);
    return w;
  }

  test("a file saved where the device reports it missing, while down, is the missing file returning", () => {
    assert.equal(recordedApart().ledger.noteMissingFileReturned(A, F), true);
  });

  test("near miss: the device queued no create of that local file", () => {
    assert.equal(recordedApart({ create: false }).ledger.noteMissingFileReturned(A, F), false);
  });

  test("near miss: the device recorded no missing item of the file then", () => {
    assert.equal(recordedApart({ missing: false }).ledger.noteMissingFileReturned(A, F), false);
  });
});
