/**
 * Owner decision I with FR-030 and FR-066, in the ledger (seed 3636, recovery, device C). The user
 * saved again in a file whose create was on its way; the device queued that save behind the create.
 * The create was answered as a conflict copy, and the device moved its local file, holding the later
 * save, to the copy's path. A rule then excludes the folder and the device loses its store under it,
 * and with the store the queued save. The folder is included again: the file there is one the device
 * does not know, so it sends a create of it. It carries the save the device's own move took there,
 * which replaced the copied version save by save (`#ownCopyReleased`).
 *
 * Still reported: each of those facts missing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C2, C3, file, h, op, path, rev, World } from "./invariant-fixtures.js";

const N = path("archive/n.md");
const COPY = path("archive/n-copy.md");
const OTHER = path("archive/o.md");
const G = file("G");
const C4 = h("four");

interface Shape {
  /** When the device lost its store. */
  readonly lost?: "under the rule" | "before the rule" | "never";
  /** What the device's move to the copy's path carried. */
  readonly moved?: "the later save" | "the copied version";
  /** The create carries another file's bytes. */
  readonly foreign?: true;
  /** The server's copy was edited since. */
  readonly edited?: true;
  readonly reconcile?: false;
  readonly second?: true;
}

function read(w: World, at: typeof N, hash: typeof C2, id: string, behind?: string): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op(id),
    contentHash: hash,
    target: behind === undefined ? { path: at } : { queued: op(behind) },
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

function save(w: World, at: typeof N, hash: typeof C2, from: typeof C2 | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

function clauses(shape: Shape = {}): string[] {
  const w = new World();
  const lost = shape.lost ?? "under the rule";
  const moved = shape.moved ?? "the later save";
  save(w, N, C2, null);
  read(w, N, C2, "OC");
  sendCreate(w, N, C2, "OC");
  if (moved === "the later save") {
    save(w, N, C3, C2);
    read(w, N, C3, "OE", "OC");
  }
  if (shape.foreign) {
    save(w, OTHER, C4, null);
    w.ledger.recordVaultRead({ device: A, path: OTHER, contentHash: C4 });
  }
  w.commit({ op: "OC", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OC", "create", "conflict-copy", { path: COPY, hash: C2, revisions: [rev("RG")] });
  w.acknowledge(A, "OC", "conflict-copy", rev("RG"), C2);
  w.ledger.recordLocalMove({
    device: A,
    fromPath: N,
    toPath: COPY,
    contentHash: moved === "the later save" ? C3 : C2,
  });
  if (moved === "the copied version") {
    save(w, COPY, C3, C2);
    w.ledger.recordVaultRead({ device: A, path: COPY, contentHash: C3 });
  }
  const lose = () =>
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [],
      storeHashes: [],
      serverDurableHashes: [],
    });
  if (lost === "before the rule") lose();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  if (lost === "under the rule") lose();
  if (shape.reconcile !== false) {
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
  }
  w.ledger.endCause(rule);
  if (shape.edited) w.commit({ op: "OX", rev: "RE", kind: "edit", hash: C4, file: G, path: COPY });
  const before = w.ledger.identity.findings.length;
  const carried = shape.foreign ? C4 : C3;
  read(w, COPY, carried, "OD");
  if (shape.second) read(w, COPY, carried, "OF");
  sendCreate(w, COPY, carried, "OD");
  if (shape.second) sendCreate(w, COPY, carried, "OF");
  return w.ledger.identity.findings.slice(before).map((finding) => finding.clause);
}

test("seed 3636: the later save the device's own move took to the copy's path is sent as a create once the store was lost under the rule", () => {
  assert.deepEqual(clauses(), []);
});

test("as before: the save made in the adopted copy after the move is sent as a create too", () => {
  assert.deepEqual(clauses({ moved: "the copied version" }), []);
});

const near: readonly (readonly [string, Shape])[] = [
  ["the device kept its store, and with it the queued save", { lost: "never" }],
  ["the store was lost before the rule began", { lost: "before the rule" }],
  ["the create carries another file's bytes", { foreign: true }],
  ["the copy was edited on the server since", { edited: true }],
  ["no reconcile ran under the rule", { reconcile: false }],
  ["a second create after one release", { second: true }],
];
for (const [name, shape] of near) {
  test(`still reported: ${name}`, () => {
    assert.notDeepEqual(clauses(shape), []);
  });
}
