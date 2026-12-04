/**
 * INV-2 and an acknowledgement that names a file the ledger had not linked to the user's file
 * (seeds 95, 136, 227, 276, 286, 437, 677 and 836 at full length). In each the server holds the
 * acknowledged bytes, readable, on the live revision the result named, and every device holds them
 * too: nothing is lost. The usual shape (seed 136): device B's operation left a conflict copy at
 * `notes/b-<revision>.md`; device A, holding the same bytes at `notes/b.md` after a recovery,
 * offers them, and the server answers `already-present` naming the copy's current revision.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkInv2 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  C1,
  C2,
  C3,
  file,
  op,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("notes/b.md");
const COPY = path("notes/b-RG.md");
const G = file("G");
const H = file("H");

/** A offers C2 at Q; the server holds C2 as the current revision RG of G, a file at COPY. */
function offered(): World {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OA"),
    kind: "reconcile-offer",
    file: null,
    path: Q,
    base: null,
    contentHash: C2,
  });
  return w;
}

function answered(w: World): void {
  w.decide(A, "OA", "reconcile-offer", "already-present", { file: null, path: COPY, hash: C2 });
  w.acknowledge(A, "OA", "already-present", rev("RG"), C2);
}

test("INV-2: bytes the server holds on the revision an already-present answer named are not lost", () => {
  const w = offered();
  answered(w);
  assertClean(checkInv2(w.state, w.ledger).filter((f) => f.clause === "acknowledged-hash"));
});

test("near miss: the named revision is no longer retained, and only an unrelated file holds the bytes", () => {
  const w = offered();
  answered(w);
  w.commit({ op: "OH", rev: "RH", kind: "create", hash: C2, file: H, path: path("other.md") });
  w.state.server.revisions = w.state.server.revisions.filter((r) => r.revisionId !== rev("RG"));
  assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /no retained revision/);
});

test("near miss: the named revision is retained but its bytes cannot be read", () => {
  const w = offered();
  answered(w);
  const blob = w.state.server.blobs.find((b) => b.contentHash === C2);
  assert.ok(blob);
  blob.readable = false;
  blob.bytesHash = null;
  assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /sha256:c2/);
});

test("near miss: a result naming a revision that was not the file's current one binds nothing", () => {
  const w = offered();
  w.commit({ op: "OG2", rev: "RG2", kind: "edit", hash: C3, file: G, path: COPY });
  answered(w);
  assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /sha256:c2/);
});

test("near miss: an edit of one file answered with another file's current revision is still refused", () => {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: COPY });
  w.userEdit(A, "OE", C2, R1, C1);
  w.acknowledge(A, "OE", "committed", rev("RG"), C2);
  assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /its own file/);
});
