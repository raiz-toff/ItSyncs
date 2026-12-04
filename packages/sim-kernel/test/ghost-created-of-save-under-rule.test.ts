/**
 * Decision I with FR-066 and FR-030 in the ledger (user-choices seed 46). Device A wrote the conflict copy G of
 * its own create beside the local file it was made of. Under a rule of A the user saved over the copy, and
 * a cold-start reconcile under the rule dropped A's binding. Once the rule ended, A met the user's file
 * there as one it does not know, and sends it as a create.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { clauses, queue, read, save, sendCreate, webChange } from "./history-kit.js";
import { A, B, C2, C3, C4, file, path, rev, World } from "./invariant-fixtures.js";

const N = path("archive/n.md");
const COPY = path("archive/n-copy.md");
const G = file("G");

interface Shape {
  readonly saved?: "before the rule" | "under it" | "after it ended";
  readonly reconcile?: "under it" | "before it" | "after it ended" | "none" | "other device";
  readonly standing?: boolean;
  readonly queued?: boolean;
}

function world(shape: Shape = {}): string[] {
  const { saved = "under it", reconcile = "under it", standing = false, queued = true } = shape;
  const w = new World();
  const reconciled = (device = A) => {
    w.ledger.recordReconcileStarted(device);
    w.ledger.recordReconcileFinished(device);
  };
  save(w, N, C2, null);
  read(w, N, C2);
  queue(w, "OC", { path: N }, C2);
  sendCreate(w, "OC", N, C2);
  w.commit({ op: "OC", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OC", "create", "conflict-copy", { path: COPY, hash: C2, revisions: [rev("RG")] });
  w.acknowledge(A, "OC", "conflict-copy", rev("RG"), C2);
  w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: COPY });
  w.ledger.recordLocalWrite({ device: A, path: COPY, contentHash: C2 });
  if (reconcile === "before it") reconciled();
  if (saved === "before the rule") save(w, COPY, C3, C2);
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  if (saved === "under it") save(w, COPY, C3, C2);
  if (reconcile === "under it") reconciled();
  if (reconcile === "other device") reconciled(B);
  if (!standing) w.ledger.endCause(rule);
  if (saved === "after it ended") save(w, COPY, C3, C2);
  if (reconcile === "after it ended") reconciled();
  // The user works on in the file the copy was made of, so the ledger has the logical file there.
  save(w, N, C4, C2);
  const before = w.ledger.identity.findings.length;
  read(w, COPY, C3);
  if (queued) queue(w, "OD", { path: COPY }, C3);
  sendCreate(w, "OD", COPY, C3);
  return clauses(w).slice(before);
}

describe("a create of the user's save under a rule, unbound by a reconcile under it", () => {
  test("carries that save", () => {
    assert.deepEqual(world(), []);
  });

  for (const [name, shape] of [
    ["the save was made before the rule", { saved: "before the rule" }],
    ["the save was made after it ended", { saved: "after it ended" }],
    ["no reconcile", { reconcile: "none" }],
    ["the reconcile was over before the rule", { reconcile: "before it" }],
    ["the reconcile came after the rule", { reconcile: "after it ended" }],
    ["another device's reconcile", { reconcile: "other device" }],
    ["the rule still stands", { standing: true }],
    ["the create was never durably queued", { queued: false }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.deepEqual(world(shape), ["G4:no-provenance"]);
    });
  }
});

interface Untouched {
  readonly reconcile?: "under it" | "before it" | "none";
  readonly server?: "there" | "changed" | "deleted";
  readonly wrote?: "before the rule" | "under it";
  readonly standing?: boolean;
}

/** G's content, which A wrote at COPY, lies there untouched when the create is sent. */
function untouched(shape: Untouched = {}): string[] {
  const { reconcile = "under it", server = "there", wrote = "before the rule" } = shape;
  const w = new World();
  const reconciled = () => {
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
  };
  const write = () => w.ledger.recordLocalWrite({ device: A, path: COPY, contentHash: C2 });
  save(w, N, C2, null);
  read(w, N, C2);
  queue(w, "OC", { path: N }, C2);
  sendCreate(w, "OC", N, C2);
  w.commit({ op: "OC", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OC", "create", "conflict-copy", { path: COPY, hash: C2, revisions: [rev("RG")] });
  w.acknowledge(A, "OC", "conflict-copy", rev("RG"), C2);
  w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: COPY });
  if (wrote === "before the rule") write();
  if (reconcile === "before it") reconciled();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  if (wrote === "under it") write();
  if (reconcile === "under it") reconciled();
  if (shape.standing !== true) w.ledger.endCause(rule);
  save(w, N, C4, C2);
  if (server === "changed") {
    w.commit({ op: "O-RE", rev: "RE", kind: "edit", hash: C3, file: G, path: COPY, origin: "web" });
  }
  if (server === "deleted") webChange(w, "RE", "delete", G, COPY, C2);
  const before = w.ledger.identity.findings.length;
  read(w, COPY, C2);
  queue(w, "OD", { path: COPY }, C2);
  sendCreate(w, "OD", COPY, C2);
  return clauses(w).slice(before);
}

describe("a create of the device's own delivered copy, untouched, that a reconcile under a rule unbound", () => {
  test("brings nothing new where the server has exactly that file", () => {
    assert.deepEqual(untouched(), []);
  });

  for (const [name, shape] of [
    ["no reconcile", { reconcile: "none" }],
    ["the reconcile was over before the rule", { reconcile: "before it" }],
    ["the server has other content there", { server: "changed" }],
    ["the server deleted the file", { server: "deleted" }],
    ["the rule still stands", { standing: true }],
  ] as [string, Untouched][]) {
    test(`still reported: ${name}`, () => {
      assert.deepEqual(untouched(shape), ["G4:no-provenance"]);
    });
  }
});
