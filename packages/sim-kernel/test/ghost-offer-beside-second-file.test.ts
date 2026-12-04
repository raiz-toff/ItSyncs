/**
 * G5 for Table K row 7 while the logical file stands at two local paths on the offering device
 * (seed 946, recovery, 81 actions; seeds 686 and 971 at full length). During device A's open
 * reconcile the user moves F's file from P to Q and saves it there. A then writes F's current
 * bytes back at P, so the ledger has the logical file at P, where the device applied it. A offers
 * the user's file where it lies, at Q, and the server commits the offer as new file G, because F
 * is deleted on the server (seed 946) or live at another path (seeds 686, 971). G continues the
 * user's file at Q.
 *
 * Accepted only when the harness itself has, lying at G's path on A, exactly the version the offer
 * carries, the user's own save, which the user saved at that path or moved there. Still reported:
 * an offer at a path where another file's version stands, an offer whose version lies elsewhere by
 * the commit, bytes the device itself wrote at the path, the user's file where only the device's
 * own move took it, and an offer while F is live at that very path.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/c.md");
const Z = path("daily/z.md");

/** The user moves F's file from P to Q on A and saves C2 there; A writes F's bytes back at P. */
function movedSavedAndRefetched(): World {
  const w = new World();
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  return w;
}

function offer(w: World, at: VaultPath = Q, hash: ContentHash = C2): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
    fromQueuedOperation: false,
  });
}

/** Table K row 7: the offer is committed as brand-new server file G. */
function commitNew(w: World, at: VaultPath = Q, hash: ContentHash = C2): void {
  w.commit({ op: "OF", rev: "RG", kind: "create", hash, file: G, path: at });
}

function explained(w: World): boolean {
  return w.ledger.identity.explanationOf(rev("RG")) !== null;
}

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

describe("an offer of the user's file beside a second local file of the same logical file", () => {
  test("seed 946 shape: with the server file deleted, the offer continues the user's file", () => {
    const w = movedSavedAndRefetched();
    assert.equal(w.ledger.identity.pathOf(w.ledger.identity.linkOf(F) as never, A), P);
    w.delete(B, "OD", "R2", R1);
    offer(w);
    commitNew(w);
    assert.deepEqual(clauses(w), []);
    assert.ok(explained(w));
    const member = w.ledger.identity.linkOf(G);
    assert.ok(member !== null, "G is linked to the user's file at Q");
    assert.equal(w.ledger.identity.occupant(A, Q)?.logical, member);
  });

  test("seeds 686, 971 shape: with the server file live at the other path, the same", () => {
    const w = movedSavedAndRefetched();
    offer(w);
    commitNew(w);
    assert.deepEqual(clauses(w), []);
    assert.ok(explained(w));
    assert.equal(w.ledger.identity.occupant(A, Q)?.logical, w.ledger.identity.linkOf(G));
  });

  test("still reported: another file's version stands at the offered path by the commit", () => {
    const w = movedSavedAndRefetched();
    w.delete(B, "OD", "R2", R1);
    offer(w);
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: Z, leavesSyncedSet: false });
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    commitNew(w);
    assert.equal(explained(w), false);
  });

  test("still reported: the offered version lies at another path by the commit", () => {
    const w = movedSavedAndRefetched();
    w.delete(B, "OD", "R2", R1);
    offer(w);
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: Z, leavesSyncedSet: false });
    commitNew(w);
    assert.equal(explained(w), false);
  });

  test("still reported: bytes the device itself wrote at the offered path", () => {
    const w = new World();
    w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: C1 });
    w.delete(B, "OD", "R2", R1);
    offer(w, Q, C1);
    commitNew(w, Q, C1);
    assert.equal(explained(w), false);
  });

  test("the user saved the file and then moved it to the offered path (seed 686 shape)", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    offer(w);
    commitNew(w);
    assert.deepEqual(clauses(w), []);
    assert.ok(explained(w));
  });

  test("still reported: the user's saved file where only the device's own move took it", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
    w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    w.delete(B, "OD", "R2", R1);
    offer(w);
    commitNew(w);
    assert.equal(explained(w), false);
  });

  test("still reported: the offer while the server file is live at that very path", () => {
    const w = movedSavedAndRefetched();
    w.commit({ op: "O-web", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
    offer(w);
    commitNew(w);
    assert.equal(explained(w), false);
  });
});
