/**
 * G5 for FR-068 under owner decision J (2026-11-22; seed 507 at 27 actions): "A file the user moves
 * while a reconcile runs may end as two files with the same content; nothing is lost."
 *
 * A device holds a queued create of a file the user saved at D. A cold-start reconcile begins, so
 * the create is frozen as an offer at D. The user moves the file to Q while the reconcile runs. The
 * scan offers the local file where it lies, at Q, and the server commits it as a new file. The
 * frozen offer then goes out at D with the same bytes, and Table K row 7 commits a second file.
 * The second file joins the family of the first; the user's own file stays the first one.
 *
 * Still reported: the same second file when the user moved the file before the reconcile began or
 * only after the first offer, an offer not marked as queued work, one with no queued work behind
 * it, one from another device, other bytes, a first offer from an earlier reconcile, a first file
 * that is not a reconcile offer, and a third file from the same queued work.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, B, C2, C3, file, op, path, rev, World } from "./invariant-fixtures.js";

const G1 = file("G1");
const G2 = file("G2");
const G3 = file("G3");
const D = path("daily/a.md");
const Q = path("archive/b.md");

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
  /** The create of the saved file is in the durable queue when the reconcile begins. */
  readonly queued?: boolean;
  /** When the user moves the file from D to Q. */
  readonly move?: "in-reconcile" | "before-reconcile" | "after-first-offer";
  /** The reconcile that sent the first offer finished, and another began, before the second. */
  readonly secondReconcile?: boolean;
  /** The first server file is made by a plain create after the reconcile, not by its offer. */
  readonly firstIsCreate?: boolean;
  readonly secondFromQueue?: boolean;
  readonly secondFrom?: DeviceId;
  readonly secondHash?: ContentHash;
}

/**
 * The user saves a new file at D on A, A queues its create, a reconcile begins, the user moves the
 * file to Q, A offers the local file at Q (server file G1) and then the frozen create at D (G2).
 */
function movedWhileQueued(options: Options = {}): World {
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
  if (options.queued ?? true) {
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: D },
    });
  }
  if (moveAt === "before-reconcile") move();
  w.ledger.recordReconcileStarted(A);
  if (moveAt === "in-reconcile") move();
  const first = moveAt === "in-reconcile" || moveAt === "before-reconcile" ? Q : D;
  w.ledger.recordVaultRead({ device: A, path: first, contentHash: C2 });
  if (options.firstIsCreate) {
    w.ledger.recordReconcileFinished(A);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OF1"),
      kind: "create",
      file: null,
      path: first,
      base: null,
      contentHash: C2,
    });
    w.ledger.recordReconcileStarted(A);
  } else offer(w, "OF1", first, C2, false);
  w.commit({ op: "OF1", rev: "RG1", kind: "create", hash: C2, file: G1, path: first });
  if (moveAt === "after-first-offer") move();
  if (options.secondReconcile) {
    w.ledger.recordReconcileFinished(A);
    w.ledger.recordReconcileStarted(A);
  }
  const hash = options.secondHash ?? C2;
  offer(w, "OF2", D, hash, options.secondFromQueue ?? true, options.secondFrom ?? A);
  w.commit({ op: "OF2", rev: "RG2", kind: "create", hash, file: G2, path: D });
  return w;
}

const explained = (w: World, revision = "RG2") =>
  w.ledger.identity.explanationOf(rev(revision)) !== null;
const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

describe("FR-068, decision J: queued work of a file the user moved while the reconcile ran is offered at its old path", () => {
  test("the second file, from the frozen offer at the old path, joins the family of the first", () => {
    const w = movedWhileQueued();
    assert.ok(explained(w, "RG1"));
    assert.ok(explained(w));
    assert.deepEqual(clauses(w), []);
    const logical = w.ledger.identity.linkOf(G1);
    assert.ok(logical !== null);
    assert.ok(w.ledger.identity.familyOf(logical).has(G2));
    assert.notEqual(w.ledger.identity.linkOf(G2), logical);
  });

  test("the user's own file stays the first server file: its next save is that file's edit", () => {
    const w = movedWhileQueued();
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C3 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: G1,
      path: null,
      base: rev("RG1"),
      contentHash: C3,
    });
    w.commit({ op: "OE", rev: "RG1b", kind: "edit", hash: C3, file: G1, path: Q });
    assert.ok(explained(w, "RG1b"));
    assert.deepEqual(clauses(w), []);
  });

  test("still reported: the user moved the file before the reconcile began", () => {
    assert.equal(explained(movedWhileQueued({ move: "before-reconcile" })), false);
  });

  test("still reported: the user moved the file only after the first offer was sent", () => {
    assert.equal(explained(movedWhileQueued({ move: "after-first-offer" })), false);
  });

  test("still reported: the second offer is not marked as coming from a queued operation", () => {
    assert.equal(explained(movedWhileQueued({ secondFromQueue: false })), false);
  });

  test("still reported: no queued work of the file is behind the second offer", () => {
    assert.equal(explained(movedWhileQueued({ queued: false })), false);
  });

  test("still reported: the second offer comes from another device", () => {
    assert.equal(explained(movedWhileQueued({ secondFrom: B })), false);
  });

  test("still reported: the second offer carries other bytes", () => {
    assert.equal(explained(movedWhileQueued({ secondHash: C3 })), false);
  });

  test("still reported: the first offer was sent in an earlier reconcile", () => {
    assert.equal(explained(movedWhileQueued({ secondReconcile: true })), false);
  });

  test("still reported: the first server file came from a create, not from this reconcile's offer", () => {
    assert.equal(explained(movedWhileQueued({ firstIsCreate: true })), false);
  });

  test("still reported: a third file from the same queued work", () => {
    const w = movedWhileQueued();
    offer(w, "OF3", D, C2, true);
    w.commit({ op: "OF3", rev: "RG3", kind: "create", hash: C2, file: G3, path: D });
    assert.ok(explained(w));
    assert.equal(explained(w, "RG3"), false);
  });
});
