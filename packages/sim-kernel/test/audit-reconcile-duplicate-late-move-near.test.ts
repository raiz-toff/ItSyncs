/**
 * Near misses of `audit-reconcile-duplicate-late-move.test.ts` (checker audit F2, finding 1; owner
 * decision J). A reconcile may leave two files for one the user moved, or that a pulled change
 * moved under it, while the reconcile ran. The second half asks that the device was given the
 * file's server file at another path than the one it offered the file at, and that the create
 * carries the version it offered or a save that replaced it in turn.
 *
 * Accepted: the audit's own sequence with the rename made before the reconcile finished; the file
 * the device offered and kept, renamed after the reconcile, while the server's file was fetched
 * elsewhere in it.
 * Still reported: the file the device fetched in the reconcile, renamed after it and sent as a
 * create instead of a move.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { A, C1, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");
const Z = path("moved/a.md");

function offerAtP(w: World): void {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C1 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C1,
    fromQueuedOperation: false,
  });
}

function createAt(w: World, at: VaultPath): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: C1 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: C1,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash: C1, file: G, path: at });
}

const explained = (w: World): boolean => w.ledger.identity.explanationOf(rev("RG")) !== null;
const clauses = (w: World): string[] => w.ledger.identity.findings.map((f) => f.clause);

describe("decision J: only a file moved, or moved under the device, while the reconcile ran", () => {
  test("accepted: the audit's sequence with the rename made before the reconcile finished", () => {
    const w = new World();
    w.ledger.recordReconcileStarted(A);
    offerAtP(w);
    // The offer's result names F where it has always been: at P.
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R1"), path: P });
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordReconcileFinished(A);
    createAt(w, Q);
    assert.deepEqual(clauses(w), []);
    assert.ok(explained(w));
  });

  /** The server moved F to Z; A, reconciling, offers its file at P and fetches F at Z. */
  const fetchedElsewhere = (): World => {
    const w = new World();
    w.commit({ op: "O-move", rev: "R2", kind: "move", hash: C1, path: Z });
    w.ledger.recordReconcileStarted(A);
    offerAtP(w);
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: Z });
    w.ledger.recordLocalWrite({ device: A, path: Z, contentHash: C1 });
    w.ledger.recordReconcileFinished(A);
    return w;
  };

  test("accepted: the file the device offered and kept, renamed after the reconcile", () => {
    const w = fetchedElsewhere();
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    createAt(w, Q);
    assert.deepEqual(clauses(w), []);
    assert.ok(explained(w));
    const logical = w.ledger.identity.linkOf(F);
    assert.ok(logical !== null && w.ledger.identity.familyOf(logical).has(G));
  });

  test("still reported: the file the device fetched, renamed after the reconcile, sent as a create", () => {
    const w = fetchedElsewhere();
    // The file at Z is F's own, bound and synced. Its rename is a move of F, never a new file.
    w.ledger.recordUserMove({ device: A, fromPath: Z, toPath: Q, leavesSyncedSet: false });
    createAt(w, Q);
    assert.equal(explained(w), false);
  });
});
