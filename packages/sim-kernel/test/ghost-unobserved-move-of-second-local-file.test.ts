/**
 * Owner decision F with FR-074 (seed 2386, recovery, device C). The user moved F's local file to P
 * and a cold-start reconcile of the device kept it there as a held item, while it fetched F's
 * current revision at Q: one logical file stands at P and at Q. While the device is down the user
 * moves the file at Q to X and saves the file at P. The device never took that move in, so the file
 * at X, and not the one saved last, becomes a new logical file, and its create is explained.
 *
 * Still reported: a create of the file at P that nothing moved, sent under the moved file's bytes;
 * a create at a path the user moved nothing to; the same create when the device was up and took the
 * user's move in with a queued move.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, F, op, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("daily/a.md");
const X = path("inbox.md");
const Y = path("notes/y.md");
const Z = path("archive/z.md");

interface Options {
  /** The device stays up. */
  readonly up?: boolean;
  /** The user moves the file at P too, while the device is down. */
  readonly heldMoved?: boolean;
}

/** L stands at P (the user's) and at Q (written from F's revision R2). */
function twoLocalFiles(options: Options = {}): World {
  const w = new World();
  w.commit({ op: "OB", rev: "R2", kind: "move", hash: C1, path: Q });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: Q });
  w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: C1 });
  if (!options.up) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: X, leavesSyncedSet: false });
  if (options.up) {
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  }
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  if (options.heldMoved) {
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Z, leavesSyncedSet: false });
  }
  if (!options.up) {
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
  }
  return w;
}

function createAt(w: World, at: VaultPath, hash = C1): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: hash,
    target: { path: at },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
  });
}

const clauses = (w: World): string[] => w.ledger.identity.findings.map((f) => f.clause);

describe("decision F: an unobserved move of one of a logical file's two local files", () => {
  test("seed 2386: the file the user moved is the new one, and its create is explained", () => {
    const w = twoLocalFiles();
    createAt(w, X);
    assert.deepEqual(clauses(w), []);
  });

  test("seed 2386 at full length: both local files moved, each is a new one where it stands", () => {
    const w = twoLocalFiles({ heldMoved: true });
    createAt(w, X);
    assert.deepEqual(clauses(w), []);
    assert.notEqual(
      w.ledger.identity.occupant(A, X)?.logical,
      w.ledger.identity.occupant(A, Z)?.logical,
    );
  });

  test("the file the user only saved stays the logical file where it was", () => {
    const w = twoLocalFiles();
    const own = w.ledger.identity.linkOf(F);
    assert.equal(w.ledger.identity.occupant(A, P)?.logical, own);
    assert.notEqual(w.ledger.identity.occupant(A, X)?.logical, own);
  });

  test("still reported: a create with the moved file's bytes at a path the user moved nothing to", () => {
    const w = twoLocalFiles();
    createAt(w, Y);
    assert.ok(clauses(w).includes("G4:no-provenance"), JSON.stringify(clauses(w)));
  });

  test("still reported: the device was up, took the move in, and sends the moved file as a create", () => {
    const w = twoLocalFiles({ up: true });
    createAt(w, X);
    assert.ok(clauses(w).length > 0);
  });

  test("still reported: the bytes of another logical file created where the moved file stands", () => {
    const w = twoLocalFiles();
    w.ledger.recordUserSave({
      device: B,
      path: Y,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    createAt(w, X, C3);
    assert.ok(clauses(w).includes("G4:no-provenance"), JSON.stringify(clauses(w)));
  });
});
