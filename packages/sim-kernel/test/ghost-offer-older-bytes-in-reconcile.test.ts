/**
 * G5 for FR-068 under owner decision J, widened for seed 391 (decision of 2026-11-25 under the
 * owner's delegation). As in `ghost-offer-moved-in-reconcile.test.ts`: a device holds a queued
 * create of a file the user saved at D, and a cold-start reconcile freezes it as an offer at D.
 * While the reconcile runs the user moves the file to Q and saves it again there. The scan offers
 * the local file where it lies, at Q, with the later bytes; the frozen offer then goes out at D
 * with the older bytes, a version the user really saved there, and Table K row 7 commits a second
 * file. Nothing is lost, and the second file joins the family of the first. In seed 391 the server
 * answered the first offer `conflict-copy`, so the first file stands at a copy path.
 *
 * Still reported: older bytes with no user move inside the reconcile, bytes the user never saved
 * at the offered path, the later bytes offered again at the old path, another device's offer,
 * and a third file from the same queued work.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, B, C2, C3, C4, file, op, path, rev, World } from "./invariant-fixtures.js";

const G1 = file("G1");
const G2 = file("G2");
const G3 = file("G3");
const D = path("daily/a.md");
const Q = path("archive/b.md");
const COPY = path("archive/b-RG1.md");

function offer(
  w: World,
  id: string,
  at: VaultPath,
  hash: ContentHash,
  fromQueuedOperation: boolean,
  device: DeviceId = A,
): void {
  w.ledger.recordOperationSent({
    device,
    operationId: op(id),
    kind: "reconcile-offer",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
    fromQueuedOperation,
  });
}

interface Options {
  /** When the user moves the file from D to Q; the later save at Q always falls in the reconcile. */
  readonly move?: "in-reconcile" | "before-reconcile";
  /** The server answers the first offer `conflict-copy`, so the first file is at a copy path. */
  readonly firstCopied?: boolean;
  readonly secondFrom?: DeviceId;
  readonly secondHash?: ContentHash;
}

/**
 * The user saves C2 at D on A, A queues its create, a reconcile begins, the user moves the file to
 * Q and saves C3 over it, A offers the local file at Q with C3 (server file G1) and then the frozen
 * create at D with C2 (G2).
 */
function movedAndSavedAgain(options: Options = {}): World {
  const w = new World();
  const moveAt = options.move ?? "in-reconcile";
  const move = () =>
    w.ledger.recordUserMove({ device: A, fromPath: D, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordUserSave({
    device: A,
    path: D,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: D, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: D },
  });
  if (moveAt === "before-reconcile") move();
  w.ledger.recordReconcileStarted(A);
  if (moveAt === "in-reconcile") move();
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C3,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C3 });
  offer(w, "OF1", Q, C3, false);
  if (options.firstCopied) {
    w.commit({ op: "OF1", rev: "RG1", kind: "conflict-copy", hash: C3, file: G1, path: COPY });
  } else {
    w.commit({ op: "OF1", rev: "RG1", kind: "create", hash: C3, file: G1, path: Q });
  }
  const hash = options.secondHash ?? C2;
  offer(w, "OF2", D, hash, true, options.secondFrom ?? A);
  w.commit({ op: "OF2", rev: "RG2", kind: "create", hash, file: G2, path: D });
  return w;
}

const explained = (w: World, revision = "RG2") =>
  w.ledger.identity.explanationOf(rev(revision)) !== null;
const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

describe("FR-068, decision J: the frozen offer at the old path carries the bytes the user saved there before moving and saving again", () => {
  test("the second file, with the older bytes, joins the family of the first", () => {
    const w = movedAndSavedAgain();
    assert.ok(explained(w, "RG1"));
    assert.ok(explained(w));
    assert.deepEqual(clauses(w), []);
    const logical = w.ledger.identity.linkOf(G1);
    assert.ok(logical !== null);
    assert.ok(w.ledger.identity.familyOf(logical).has(G2));
    assert.notEqual(w.ledger.identity.linkOf(G2), logical);
  });

  test("seed 391 shape: the first offer was answered with a conflict copy at a copy path", () => {
    const w = movedAndSavedAgain({ firstCopied: true });
    assert.ok(explained(w, "RG1"));
    assert.ok(explained(w));
    assert.deepEqual(clauses(w), []);
    const logical = w.ledger.identity.linkOf(G1);
    assert.ok(logical !== null && w.ledger.identity.familyOf(logical).has(G2));
  });

  test("still reported: the user moved the file before the reconcile began", () => {
    assert.equal(explained(movedAndSavedAgain({ move: "before-reconcile" })), false);
    const copied = movedAndSavedAgain({ move: "before-reconcile", firstCopied: true });
    assert.equal(explained(copied), false);
  });

  test("still reported: the frozen offer carries bytes the user never saved at that path", () => {
    assert.equal(explained(movedAndSavedAgain({ secondHash: C4 })), false);
  });

  test("still reported: the frozen offer carries the later bytes, which no queue item holds from that path", () => {
    assert.equal(explained(movedAndSavedAgain({ secondHash: C3 })), false);
  });

  test("still reported: the second offer comes from another device", () => {
    assert.equal(explained(movedAndSavedAgain({ secondFrom: B })), false);
  });

  test("still reported: a third file from the same queued work", () => {
    const w = movedAndSavedAgain();
    offer(w, "OF3", D, C2, true);
    w.commit({ op: "OF3", rev: "RG3", kind: "create", hash: C2, file: G3, path: D });
    assert.equal(explained(w, "RG3"), false);
  });
});
