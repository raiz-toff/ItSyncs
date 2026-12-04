/**
 * Owner decision I with FR-030 and FR-066, in the ledger (seed 2978, device B). The device's create
 * was answered as a conflict copy and the device moved its local file to the copy's path. A rule
 * excludes the folder, and a cold-start reconcile under the rule drops the binding. The folder is
 * included again: the untouched file there is one the device does not know, so it sends a create of
 * it, which the server answers `already-present`. It carries the version the copy was made of
 * (`#ownCopyReleased`).
 *
 * Still reported: each of those facts missing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C2, C3, file, op, path, rev, World } from "./invariant-fixtures.js";

const N = path("archive/n.md");
const COPY = path("archive/n-copy.md");
const G = file("G");

interface Shape {
  readonly rule?: "before the copy" | "none" | "still standing";
  readonly reconcile?: "before the rule" | "after it ended" | "none";
  /** The server's copy was changed, moved or deleted since. */
  readonly copy?: "edited" | "moved" | "deleted";
  readonly moved?: false;
  /** When the device lost its store, if it did. */
  readonly lost?: "under the rule" | "before the move" | "after the rule";
  readonly answered?: false;
  /** The logical file has a server file of its own, so the copy stands beside it. */
  readonly beside?: true;
  readonly second?: true;
}

function read(w: World, at: typeof N, hash: typeof C2, id: string): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op(id),
    contentHash: hash,
    target: { path: at },
  });
}

function sendCreate(w: World, at: typeof N, hash: typeof C2, id: string): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
  });
}

function clauses(shape: Shape = {}): string[] {
  const w = new World();
  if (shape.beside) {
    w.ledger.recordUserSave({
      device: A,
      path: N,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    read(w, N, C3, "OA");
    sendCreate(w, N, C3, "OA");
    w.commit({ op: "OA", rev: "RA", kind: "create", hash: C3, file: file("OWN"), path: N });
    w.acknowledge(A, "OA", "committed", rev("RA"), C3);
  }
  w.ledger.recordUserSave({
    device: A,
    path: N,
    contentHash: C2,
    derivedFromHash: shape.beside ? C3 : null,
    priorLocalHash: shape.beside ? C3 : null,
  });
  read(w, N, C2, "OC");
  sendCreate(w, N, C2, "OC");
  const early =
    shape.rule === "before the copy"
      ? w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" })
      : null;
  w.commit({ op: "OC", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  if (shape.answered !== false) {
    w.decide(A, "OC", "create", "conflict-copy", { path: COPY, hash: C2, revisions: [rev("RG")] });
    w.acknowledge(A, "OC", "conflict-copy", rev("RG"), C2);
  }
  const lose = () =>
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [],
      storeHashes: [],
      serverDurableHashes: [],
    });
  if (shape.lost === "before the move") lose();
  if (shape.moved !== false) {
    w.ledger.recordLocalMove({ device: A, fromPath: N, toPath: COPY, contentHash: C2 });
  }
  const reconciled = () => {
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
  };
  if (shape.reconcile === "before the rule") reconciled();
  const rule =
    shape.rule === "none"
      ? null
      : (early ?? w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" }));
  if (shape.lost === "under the rule") lose();
  if (shape.reconcile === undefined) reconciled();
  if (rule !== null && shape.rule !== "still standing") w.ledger.endCause(rule);
  if (shape.lost === "after the rule") lose();
  if (shape.reconcile === "after it ended") reconciled();
  if (shape.copy === "edited")
    w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C3, file: G, path: COPY });
  if (shape.copy === "moved")
    w.commit({ op: "OE", rev: "RE", kind: "move", hash: C2, file: G, path: path("m.md") });
  if (shape.copy === "deleted")
    w.commit({
      op: "OE",
      rev: "RE",
      kind: "delete",
      hash: C2,
      file: G,
      path: COPY,
      state: "deleted",
    });
  const before = w.ledger.identity.findings.length;
  read(w, COPY, C2, "OD");
  if (shape.second) read(w, COPY, C2, "OF");
  sendCreate(w, COPY, C2, "OD");
  if (shape.second) sendCreate(w, COPY, C2, "OF");
  return w.ledger.identity.findings.slice(before).map((finding) => finding.clause);
}

test("seed 886: also where the copy stands beside the logical file's own server file", () => {
  assert.deepEqual(clauses({ beside: true }), []);
});

test("still reported: the same with the copy changed, or no reconcile under the rule", () => {
  for (const shape of [{ copy: "edited" }, { copy: "deleted" }, { reconcile: "none" }] as const) {
    assert.notDeepEqual(clauses({ beside: true, ...shape }), [], JSON.stringify(shape));
  }
});

test("decision I (seed 2978): the device's own adopted copy, dropped by a reconcile under the rule, is sent as a create after it", () => {
  assert.deepEqual(clauses(), []);
});

test("user-choices seed 836: so is one moved there under the rule, once the device lost its store under it", () => {
  assert.deepEqual(clauses({ rule: "before the copy", lost: "under the rule" }), []);
});

const near: readonly (readonly [string, Shape])[] = [
  ["no rule covered the path", { rule: "none" }],
  ["the rule still stands", { rule: "still standing" }],
  ["the rule began before the device moved the file there", { rule: "before the copy" }],
  [
    "so, and the store was lost before the move",
    { rule: "before the copy", lost: "before the move" },
  ],
  [
    "so, and the store was lost after the rule",
    { rule: "before the copy", lost: "after the rule" },
  ],
  ["the reconcile ran before the rule began", { reconcile: "before the rule" }],
  ["the reconcile ran after the rule ended", { reconcile: "after it ended" }],
  ["no reconcile ran", { reconcile: "none" }],
  ["the copy was edited on the server since", { copy: "edited" }],
  ["the copy was deleted on the server since", { copy: "deleted" }],
  ["the device never moved its file to the copy's path", { moved: false }],
  ["the device had no answer when it moved the file", { answered: false }],
  ["a second create after one release", { second: true }],
];
for (const [name, shape] of near) {
  test(`still reported: ${name}`, () => {
    assert.deepEqual(clauses(shape), ["G4:no-provenance"]);
  });
}

test("near miss: where the copy was moved on, decision I's own rule judges the create, and a file only a machine put there stays reported", () => {
  assert.deepEqual(clauses({ copy: "moved" }), ["G4:no-provenance"]);
});
