/**
 * FR-030 with FR-066 in the ledger (seed 886, recovery). Device A's create ended as conflict copy G, it was told
 * so and moved its local file to COPY itself. A later reconcile offers the untouched bytes there, and the
 * server answers `already-present`: the offer carries the version the create carried.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { clauses, queue, read, save, sendCreate, sendOffer, webChange } from "./history-kit.js";
import { A, C2, C3, file, path, rev, World } from "./invariant-fixtures.js";

const N = path("archive/n.md");
const COPY = path("archive/n-copy.md");
const G = file("G");

interface Shape {
  readonly answered?: boolean;
  readonly moved?: boolean;
  readonly reconcile?: "after" | "before" | "none";
  readonly server?: "edited" | "moved" | "deleted";
  readonly create?: boolean;
}

function world(shape: Shape = {}): string[] {
  const { answered = true, moved = true, reconcile = "after", create = false } = shape;
  const w = new World();
  save(w, N, C2, null);
  read(w, N, C2);
  queue(w, "OC", { path: N }, C2);
  sendCreate(w, "OC", N, C2);
  w.commit({ op: "OC", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OC", "create", "conflict-copy", { path: COPY, hash: C2, revisions: [rev("RG")] });
  if (answered) w.acknowledge(A, "OC", "conflict-copy", rev("RG"), C2);
  if (reconcile === "before") w.ledger.recordReconcileStarted(A);
  if (moved) w.ledger.recordLocalMove({ device: A, fromPath: N, toPath: COPY, contentHash: C2 });
  if (reconcile === "after") w.ledger.recordReconcileStarted(A);
  if (shape.server === "edited") webChange(w, "RE", "create", G, COPY, C3);
  if (shape.server === "moved") webChange(w, "RE", "move", G, path("g.md"), C2);
  if (shape.server === "deleted") webChange(w, "RE", "delete", G, COPY, C2);
  const before = w.ledger.identity.findings.length;
  read(w, COPY, C2);
  if (create) {
    queue(w, "OF", { path: COPY }, C2);
    sendCreate(w, "OF", COPY, C2);
  } else sendOffer(w, "OF", COPY, C2, false);
  return clauses(w).slice(before);
}

describe("an offer of the device's own adopted copy where it lies", () => {
  test("carries the copied version", () => {
    assert.deepEqual(world(), []);
  });

  for (const [name, shape] of [
    ["the device had no answer when it moved the file", { answered: false }],
    ["the device never moved its file there", { moved: false }],
    ["the reconcile began before the move", { reconcile: "before" }],
    ["no reconcile", { reconcile: "none" }],
    ["the copy was edited since", { server: "edited" }],
    ["a create outside a reconcile", { create: true }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.deepEqual(world(shape), ["G4:no-provenance"]);
    });
  }
});
