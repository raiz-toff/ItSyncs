/**
 * INV-11 after a new server file was linked to the user's local file (seed 763 at 114 actions,
 * device A). When a create or an offer is accepted as new server file G for a file that already
 * has a server file, the ledger puts a version of the same bytes in place of the one the user's
 * local file held (`#linkContinuation`). The device may read the file only after that, so the
 * edit of G it sends carries that version. It stands for the user's save it replaced: the same
 * bytes in the same local file. So the edit is derived from what that save was derived from.
 *
 * Still reported: such an edit whose base holds other content than the save came from, and an
 * edit of bytes no user saved.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, RevisionId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { A, C1, C2, C3, C4, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const AWAY = path("archive/a.md");
const R = path("notes/r.md");

function save(w: World, at: typeof P, hash: ContentHash, from: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

/**
 * Another device moved F away on the server. A offers its local file (C2) at P in a reconcile; the
 * user saves C3 in it and moves it to R; the offer commits as new server file G at P. The device
 * reads the file at R only then, and sends its bytes as an edit of G on the base it names.
 */
function editedAfterOffer(base: RevisionId, edited: ContentHash = C3): World {
  const w = new World();
  save(w, P, C2, C1);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: AWAY });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
    fromQueuedOperation: false,
  });
  save(w, P, C3, C2);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: R, leavesSyncedSet: false });
  w.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G, path: P });
  if (base !== rev("RG")) {
    w.commit({ op: "OX", rev: "RX", kind: "edit", hash: C4, file: G, path: P, origin: "web" });
  }
  assert.ok(w.ledger.identity.explanationOf(rev("RG")) !== null, "the offer's file is explained");
  w.ledger.recordVaultRead({ device: A, path: R, contentHash: edited });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: P,
    base,
    contentHash: edited,
  });
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: edited, file: G, path: P });
  w.decide(A, "OE", "edit", "committed", {
    base,
    hash: edited,
    file: G,
    revisions: [rev("RE")],
  });
  return w;
}

function clauses(w: World): string[] {
  return [
    ...w.ledger.identity.findings.map((finding) => finding.clause),
    ...checkInv11(w.state, w.ledger).map((finding) => finding.clause),
  ];
}

test("an edit of the new file carrying the save the user made before the link is derived from that save", () => {
  const w = editedAfterOffer(rev("RG"));
  assert.deepEqual(clauses(w), []);
});

test("still reported: that edit on a base holding other content than the save came from", () => {
  const w = editedAfterOffer(rev("RX"));
  assert.deepEqual(clauses(w), ["base-content"]);
});

test("still reported: an edit of the new file with bytes no user saved", () => {
  const w = editedAfterOffer(rev("RG"), C4);
  assert.ok(clauses(w).includes("G4:no-provenance"), JSON.stringify(clauses(w)));
});
