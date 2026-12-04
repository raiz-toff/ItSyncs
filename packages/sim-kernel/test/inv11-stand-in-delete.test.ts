/**
 * INV-11 `base-content` for a delete whose removed content is a stand-in version's (seed 80 at
 * full length, device A). The ledger puts a version in place of the user's unsent save when an offer
 * is accepted as new server file G (`standsFor`). The user then deletes that file: the delete
 * names the stand-in, which is no save of its own, so the content removed is read as the content
 * the stand-in holds. It is the content of the save the stand-in stands for, so the chain goes back
 * from that save to what the server held, as for an unsent save.
 *
 * Still reported: the same delete on a base holding other content, and a delete of a stand-in
 * whose save reached the server first.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, RevisionId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { A, C1, C2, C3, file, h, op, P, path, rev, World } from "./invariant-fixtures.js";

const C5 = h("c5");
const G = file("G");
const Q = path("archive/a.md");

function saveAndRead(w: World, hash: ContentHash, from: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: hash });
}

/**
 * A saved C2 over F at P and queued it; the web moved F away. A's reconcile offers C2, the user
 * saves C3 before the server commits the offer as file G with C2, and the ledger puts a stand-in
 * holding C3 in place of that save. The user deletes the file and A sends a delete of G on `base`.
 */
function deletedAfterLink(base: RevisionId, extra?: (w: World) => void): World {
  const w = new World();
  saveAndRead(w, C2, C1);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C2,
    target: { file: file("F") },
  });
  w.commit({ op: "O-web", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
    fromQueuedOperation: true,
  });
  saveAndRead(w, C3, C2);
  w.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G, path: P });
  w.acknowledge(A, "OF", "committed", rev("RG"), C2);
  assert.ok(w.ledger.identity.explanationOf(rev("RG")) !== null, "the offer is accepted");
  extra?.(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "delete" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OD"),
    kind: "delete",
    file: G,
    path: P,
    base,
    contentHash: null,
  });
  w.commit({ op: "OD", rev: "RD", kind: "delete", hash: C2, file: G, path: P, state: "deleted" });
  w.decide(A, "OD", "delete", "committed", { base, file: G, path: P, revisions: [rev("RD")] });
  return w;
}

function clauses(w: World): string[] {
  return checkInv11(w.state, w.ledger).map((finding) => finding.clause);
}

test("a delete of a stand-in is a delete of the content the server held before the unsent save", () => {
  const w = deletedAfterLink(rev("RG"));
  assert.deepEqual(clauses(w), []);
});

test("near miss: that delete on a base holding other content is reported", () => {
  const w = deletedAfterLink(rev("RX"), (x) =>
    x.commit({ op: "OX", rev: "RX", kind: "edit", hash: C5, file: G, path: P, origin: "web" }),
  );
  assert.deepEqual(clauses(w), ["base-content"]);
});

test("near miss: when the stand-in's bytes reached the server first, the delete is of those bytes", () => {
  // A sent the stand-in's content (C3) as an edit of G, and the server holds it: the removed
  // content is C3 and the delete names the revision holding it.
  const w = deletedAfterLink(rev("RE1"), (x) => {
    x.ledger.recordOperationSent({
      device: A,
      operationId: op("OE1"),
      kind: "edit",
      file: G,
      path: P,
      base: rev("RG"),
      contentHash: C3,
    });
    x.commit({ op: "OE1", rev: "RE1", kind: "edit", hash: C3, file: G, path: P });
    x.decide(A, "OE1", "edit", "committed", {
      base: rev("RG"),
      hash: C3,
      file: G,
      revisions: [rev("RE1")],
    });
  });
  assert.deepEqual(clauses(w), []);
});
