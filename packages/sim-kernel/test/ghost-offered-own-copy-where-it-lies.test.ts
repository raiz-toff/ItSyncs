/**
 * Decision J with FR-030 in the ledger (user-choices seed 736). Device A wrote conflict copy G of its own create
 * at COPY, beside the local file the copy was made of. The server then moved G away, and a cold-start
 * reconcile of A met the untouched bytes at COPY as a file it does not know: it offered them there, and the
 * server committed a new file.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  clauses,
  commitsNew,
  queue,
  REPORTED,
  read,
  save,
  sendCreate,
  sendOffer,
  webChange,
} from "./history-kit.js";
import { A, C2, C4, file, path, rev, World } from "./invariant-fixtures.js";

const N = path("archive/n.md");
const COPY = path("archive/n-copy.md");
const G = file("G");
const K = file("K");

interface Shape {
  readonly moved?: boolean;
  readonly reconcile?: "after the write" | "before the write" | "none";
  readonly create?: boolean;
}

function world(shape: Shape = {}): string[] {
  const { moved = true, reconcile = "after the write" } = shape;
  const { create = false } = shape;
  const w = new World();
  save(w, N, C2, null);
  read(w, N, C2);
  queue(w, "OC", { path: N }, C2);
  sendCreate(w, "OC", N, C2);
  w.commit({ op: "OC", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OC", "create", "conflict-copy", { path: COPY, hash: C2, revisions: [rev("RG")] });
  w.acknowledge(A, "OC", "conflict-copy", rev("RG"), C2);
  w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: COPY });
  if (reconcile === "before the write") w.ledger.recordReconcileStarted(A);
  w.ledger.recordLocalWrite({ device: A, path: COPY, contentHash: C2 });
  save(w, N, C4, C2);
  if (moved) webChange(w, "RM", "move", G, path("g.md"), C2);
  if (reconcile === "after the write") w.ledger.recordReconcileStarted(A);
  read(w, COPY, C2);
  if (create) {
    queue(w, "OF", { path: COPY }, C2);
    sendCreate(w, "OF", COPY, C2);
  } else sendOffer(w, "OF", COPY, C2, false);
  commitsNew(w, "OF", COPY, C2, K);
  return clauses(w);
}

describe("the device's own copy, offered where the reconcile found it", () => {
  test("the new file is explained", () => {
    assert.deepEqual(world(), []);
  });

  for (const [name, shape] of [
    ["the server still has the copy there", { moved: false }],
    ["the reconcile began before the device wrote the copy", { reconcile: "before the write" }],
    ["no reconcile", { reconcile: "none" }],
    ["a create outside any reconcile", { create: true }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.ok(world(shape).includes(REPORTED) || world(shape).includes("G4:no-provenance"));
    });
  }
});
