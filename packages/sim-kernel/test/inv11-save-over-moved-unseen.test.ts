/**
 * INV-11 `base-content` (seed 1741, device C). The user moves F's file to M, the device queues it
 * there as a create, and the user saves C2 in it. The device crashes before it reads that save or
 * takes the move in, so the ledger puts a version of C2 at M that stands for the moved file there.
 * The user then saves C3 over it. The C2 save never reached the server, so the edit of C3 on the
 * create's own revision, holding C1, is derived from C1. Still reported: an edit on a base holding
 * other content, and the same edit when the server held C2 before it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, RevisionId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { A, C1, C2, C3, file, h, op, P, path, rev, World } from "./invariant-fixtures.js";

const M = path("notes/c.md");
const G = file("G");
const C5 = h("c5");

function save(w: World, hash: ContentHash, from: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: M,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

function edit(w: World, id: string, hash: ContentHash, base: RevisionId): void {
  w.ledger.recordVaultRead({ device: A, path: M, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "edit",
    file: G,
    path: M,
    base,
    contentHash: hash,
  });
  w.commit({ op: id, rev: `R-${id}`, kind: "edit", hash, file: G, path: M });
  w.decide(A, id, "edit", "committed", { base, hash, file: G, revisions: [rev(`R-${id}`)] });
}

function shape(between: "nothing" | "web-edit" | "c2-sent"): World {
  const w = new World();
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: M, leavesSyncedSet: false });
  w.ledger.recordVaultRead({ device: A, path: M, contentHash: C1 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C1,
    target: { path: M },
  });
  save(w, C2, C1);
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  if (between !== "c2-sent") save(w, C3, C2);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: M,
    base: null,
    contentHash: C1,
  });
  w.commit({ op: "OC", rev: "RC", kind: "create", hash: C1, file: G, path: M });
  let base = rev("RC");
  if (between === "web-edit") {
    w.commit({ op: "OX", rev: "RX", kind: "edit", hash: C5, file: G, path: M, origin: "web" });
    base = rev("RX");
  }
  if (between === "c2-sent") {
    edit(w, "OE1", C2, rev("RC"));
    save(w, C3, C2);
  }
  edit(w, "OE", C3, base);
  return w;
}

const clauses = (w: World): string[] =>
  checkInv11(w.state, w.ledger)
    .filter((f) => f.message.includes("OE "))
    .map((f) => f.clause);

test("a save over the moved file's unsent bytes is derived from what the create holds", () => {
  assert.deepEqual(clauses(shape("nothing")), []);
});

test("near miss: a base holding other content is reported", () => {
  assert.deepEqual(clauses(shape("web-edit")), ["base-content"]);
});

test("near miss: the server held the bytes saved before, so the walk stops there", () => {
  assert.deepEqual(clauses(shape("c2-sent")), ["base-content"]);
});
