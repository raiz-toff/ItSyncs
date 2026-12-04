/**
 * FR-030: once a device's conflict copy is acknowledged, its local file becomes the copy G, and the
 * ledger keeps that adopted file under the original's logical file. When another device deletes G,
 * the delivered delete entry of G removes the adopted file, and INV-3 traces that removal to the
 * journaled delete (docs/repros/adopted-copy-deleted-elsewhere.mjs). A removal with no delete of
 * the copy delivered first, before the copy was acknowledged, or of the original's file, is still
 * reported.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Seq } from "@obsidockd/protocol";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, C1, C2, C3, F, file, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/a-copy.md");
const X = path("notes/x.md");
const RG1 = rev("RG1");
const RG2 = rev("RG2");

interface Options {
  /** When the delete entry of G reaches A: after or before A's copy is acknowledged, or never. */
  readonly delivered?: "after-ack" | "before-ack" | "never";
  /** Whose file A removes at the copy's path: the adopted file, or a file A started elsewhere. */
  readonly removed?: "copy" | "other";
}

/**
 * A saves C2 over F and sends it as a conflict copy, committed as G at Q; A's local file moves to
 * Q and becomes G. Another device's delete of G commits, its entry reaches A, and A removes a file.
 */
function adoptedThenDeleted(options: Options = {}): World {
  const { delivered = "after-ack", removed = "copy" } = options;
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.sendConflictCopy(A, "O3", C2, R1);
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  const deliver = (): void => {
    w.commit({
      op: "OD",
      rev: "RG2",
      kind: "delete",
      hash: C2,
      file: G,
      path: Q,
      state: "deleted",
    });
    const seq = w.state.server.journal.at(-1)?.seq as Seq;
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: w.state.server.currentEpoch,
      seq,
      kind: "delete",
      file: G,
      revision: RG2,
      path: Q,
    });
  };
  if (delivered === "before-ack") deliver();
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
  if (delivered === "after-ack") deliver();
  if (removed === "copy") w.removal(A, Q, C2);
  else {
    const started = w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.removal(A, Q, C2, { logical: started.logical });
  }
  return w;
}

function localRemovals(w: World): string[] {
  return checkInv3(w.state, w.ledger)
    .filter((finding) => finding.clause === "local-removal")
    .map((finding) => finding.message);
}

test("the setup keeps A's adopted file under the original's logical file", () => {
  const w = adoptedThenDeleted();
  const held = w.dev(A).removals[0]?.logical;
  assert.ok(held !== null && held !== undefined);
  assert.equal(w.ledger.identity.canonical(held), w.ledger.identity.linkOf(F));
  assert.notEqual(w.ledger.identity.linkOf(G), w.ledger.identity.linkOf(F));
  assert.ok(w.ledger.identity.adoptedCopy(A, held, G, w.ledger.stamp()));
});

test("a journaled delete of the copy explains the removal of the adopter's file at its path", () => {
  assert.deepEqual(localRemovals(adoptedThenDeleted()), []);
});

test("the adopter's removal with no delete of the copy delivered first is still reported", () => {
  const found = localRemovals(adoptedThenDeleted({ delivered: "never" }));
  assert.equal(found.length, 1);
  assert.match(found[0] ?? "", /no journaled delete of this file reached the device first/);
});

test("a delete of the copy delivered before the copy was acknowledged explains nothing", () => {
  assert.equal(localRemovals(adoptedThenDeleted({ delivered: "before-ack" })).length, 1);
});

test("a delete of the copy does not explain a removal at another path, such as the original's", () => {
  const w = adoptedThenDeleted();
  w.removal(A, P, C1, { logical: w.ledger.identity.linkOf(F) });
  const found = localRemovals(w);
  assert.equal(found.length, 1);
  assert.match(found[0] ?? "", new RegExp(`removed ${P} `));
});

test("a delete of the copy does not explain removing another logical file's file at its path", () => {
  const w = adoptedThenDeleted({ removed: "other" });
  assert.equal(localRemovals(w).length, 1);
});
