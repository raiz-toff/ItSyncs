/**
 * INV-11 `base-content` for an edit made over a save the server holds only on another file (seed
 * 3882 at 245 actions, device B; seed 3182). The device's reconcile offers the user's save C2, the
 * user saves C3 over it, and the server keeps the offer as conflict copy G. The device then sends C3
 * as an edit of F, whose content it last knew is C1. F never held C2, so the edit of F goes on
 * from C1, which the user's chain of saves started from.
 *
 * The same for a delete (seed 533, device C): the reconcile's offer of C2 became G, which A never
 * adopted, and the user then deletes the file of F.
 *
 * Still reported: that edit on a base holding other content, the edit on the older base when F itself
 * held C2, and an edit on a base another device's change came after; and a delete likewise.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, RevisionId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { A, B, C1, C2, C3, F, file, h, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const COPY = path("notes/a-copy.md");
const C5 = h("c5");

function save(w: World, hash: ContentHash, from: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: hash });
}

function edit(w: World, name: string, revName: string, base: RevisionId, hash: ContentHash): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(name),
    kind: "edit",
    file: F,
    path: P,
    base,
    contentHash: hash,
  });
  w.commit({ op: name, rev: revName, kind: "edit", hash });
  w.decide(A, name, "edit", "committed", { base, hash, revisions: [rev(revName)] });
}

/** C2 became conflict copy G; C3, saved over it, is sent as an edit of F on `base`. */
function savedOver(base: RevisionId, before?: (w: World) => void, after?: typeof before): World {
  const w = new World();
  before?.(w);
  save(w, C2, C1);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  save(w, C3, C2);
  w.commit({ op: "OC", rev: "RC", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OC", "conflict-copy", "conflict-copy", {
    base: R1,
    hash: C2,
    revisions: [rev("RC")],
  });
  after?.(w);
  edit(w, "OE", "RE", base, C3);
  return w;
}

function clauses(w: World): string[] {
  return checkInv11(w.state, w.ledger).map((finding) => finding.clause);
}

test("the edit goes on from what the file it names last held of the user's saves", () => {
  assert.deepEqual(clauses(savedOver(R1)), []);
});

test("near miss: that edit on a base holding other content is reported", () => {
  const w = savedOver(rev("R2"), (x) => x.edit(B, "OB", "R2", C5, R1, C1));
  assert.deepEqual(clauses(w), ["base-content"]);
});

test("near miss: when the file itself held the save, an edit on the older base is reported", () => {
  const w = savedOver(R1, undefined, (x) => edit(x, "OF", "R2", R1, C2));
  assert.ok(clauses(w).includes("base-content"), JSON.stringify(clauses(w)));
});

test("near miss: another device's change of the file since the base is reported", () => {
  const w = savedOver(R1, undefined, (x) =>
    x.commit({ op: "OB", rev: "R2", kind: "edit", hash: C5, origin: "web" }),
  );
  assert.equal(clauses(w).length, 1);
});

/** The offer of C2 became G, which A did not adopt; the user deletes the file and A deletes F on `base`. */
function deletedOver(base: RevisionId, before?: (w: World) => void, after?: typeof before): World {
  const w = new World();
  before?.(w);
  save(w, C2, C1);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OC", rev: "RC", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OC", "reconcile-offer", "conflict-copy", { hash: C2, revisions: [rev("RC")] });
  w.acknowledge(A, "OC", "conflict-copy", rev("RC"), C2);
  after?.(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "delete",
    file: F,
    path: P,
    base,
    contentHash: null,
  });
  const hash = w.ledger.revision(base)?.contentHash ?? C1;
  w.commit({ op: "OE", rev: "RE", kind: "delete", hash, state: "deleted" });
  w.decide(A, "OE", "delete", "committed", { base, revisions: [rev("RE")] });
  return w;
}

test("seed 533: the delete goes on from what the file it names last held", () => {
  assert.deepEqual(clauses(deletedOver(R1)), []);
});

test("near miss: that delete on a base holding other content is reported", () => {
  const w = deletedOver(rev("R2"), (x) => x.edit(B, "OB", "R2", C5, R1, C1));
  assert.deepEqual(clauses(w), ["base-content"]);
});

test("near miss: when the file itself held the save, a delete on the older base is reported", () => {
  const w = deletedOver(R1, undefined, (x) => edit(x, "OF", "R2", R1, C2));
  assert.ok(clauses(w).includes("base-content"), JSON.stringify(clauses(w)));
});
