/**
 * Table K row 7 and what follows (seed 196, recovery, 37 actions, device C). A device that lost
 * its state offers the local file where the user keeps it, and the server commits the offer as a
 * brand-new file G there, because the file's own server file is elsewhere by then. The device binds
 * the path to G, so the user's later saves there are sent as edits of G. On that device the file at
 * the path is from then on G's logical file, in the old file's family, as for the other ways a new
 * server file continues a file's work (`#linkContinuation`).
 *
 * Still reported: another device's save of the old file sent as an edit of G, and this device's
 * later save sent as an edit of the old server file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, DeviceId, FileId } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, C4, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

function save(w: World, device: DeviceId, hash: ContentHash, from: ContentHash): void {
  w.ledger.recordUserSave({
    device,
    path: P,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device, path: P, contentHash: hash });
}

const AWAY = path("archive/a.md");

/**
 * Another device moved F away on the server. A offers its local file at P in a reconcile, and the
 * offer commits as new server file G at P.
 */
function offeredAsNewFile(w: World, movedAway = true): void {
  save(w, A, C2, C1);
  if (movedAway) w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: AWAY });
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
  w.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G, path: P });
  assert.ok(w.ledger.identity.explanationOf(rev("RG")) !== null, "the offer's file is explained");
}

function editSent(w: World, device: DeviceId, of: FileId, base: string, hash: ContentHash): void {
  w.ledger.recordOperationSent({
    device,
    operationId: op("OE"),
    kind: "edit",
    file: of,
    path: P,
    base: rev(base),
    contentHash: hash,
  });
}

test("Table K row 7: the offering device's later save at the path is an edit of the new file", () => {
  const w = new World();
  offeredAsNewFile(w);
  save(w, A, C3, C2);
  editSent(w, A, G, "RG", C3);
  assert.deepEqual(clauses(w), []);
  const old = w.ledger.identity.linkOf(F);
  assert.ok(
    old !== null && w.ledger.identity.familyOf(old).has(G),
    "G is in the old file's family",
  );
  assert.equal(w.ledger.identity.linkOf(G) === old, false, "G3 stays one-to-one");
});

test("still reported: another device's save of the old file sent as an edit of the new file", () => {
  const w = new World();
  offeredAsNewFile(w);
  save(w, B, C4, C1);
  editSent(w, B, G, "RG", C4);
  assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
});

test("still reported: the offering device's later save sent as an edit of the old server file", () => {
  const w = new World();
  offeredAsNewFile(w);
  save(w, A, C3, C2);
  editSent(w, A, F, "RM", C3);
  assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
});

test("unchanged: with the old server file still at that path, the later save sent to the new file is reported", () => {
  const w = new World();
  offeredAsNewFile(w, false);
  save(w, A, C3, C2);
  editSent(w, A, G, "RG", C3);
  assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
});
