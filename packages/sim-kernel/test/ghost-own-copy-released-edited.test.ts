/**
 * Owner decision I with FR-030, FR-066 and FR-068, in the ledger (seed 4483, device A). As in seed 2978
 * (`ghost-own-copy-released.test.ts`), but the user saved over the adopted copy before the rule began.
 * The reconcile under the rule drops the binding and offers the queued save, which the server answers
 * with a copy. Once the folder is included again the file there is one the device does not know, so it
 * sends a create of that very save. Still reported: each of those facts missing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C2, C3, C4, file, op, path, rev, World } from "./invariant-fixtures.js";

const N = path("archive/n.md");
const COPY = path("archive/n-copy.md");
const AGAIN = path("archive/n-copy-again.md");
const G = file("G");
const H = file("H");

interface Shape {
  readonly offered?: "no" | "elsewhere" | "not queued work";
  readonly answered?: false;
  readonly rule?: false;
  readonly savedSince?: true;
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

function save(w: World, at: typeof N, hash: typeof C2, over: typeof C2 | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: over,
    priorLocalHash: over,
  });
}

function clauses(shape: Shape = {}): string[] {
  const w = new World();
  save(w, N, C2, null);
  read(w, N, C2, "OC");
  sendCreate(w, N, C2, "OC");
  save(w, N, C3, C2);
  w.ledger.recordVaultRead({ device: A, path: N, contentHash: C3 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OQ"),
    contentHash: C3,
    target: { queued: op("OC") },
  });
  w.commit({ op: "OC", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OC", "create", "conflict-copy", { path: COPY, hash: C2, revisions: [rev("RG")] });
  w.acknowledge(A, "OC", "conflict-copy", rev("RG"), C2);
  w.ledger.recordLocalMove({ device: A, fromPath: N, toPath: COPY, contentHash: C3 });
  w.ledger.recordVaultRead({ device: A, path: COPY, contentHash: C3 });
  const rule =
    shape.rule === false
      ? null
      : w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  w.ledger.recordReconcileStarted(A);
  w.ledger.recordVaultRead({ device: A, path: COPY, contentHash: C3 });
  if (rule !== null) w.ledger.endCause(rule);
  if (shape.offered !== "no") {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OF"),
      kind: "reconcile-offer",
      file: null,
      path: shape.offered === "elsewhere" ? N : COPY,
      base: null,
      contentHash: C3,
      fromQueuedOperation: shape.offered !== "not queued work",
    });
    w.commit({ op: "OF", rev: "RH", kind: "conflict-copy", hash: C3, file: H, path: AGAIN });
    if (shape.answered !== false) w.acknowledge(A, "OF", "conflict-copy", rev("RH"), C3);
  }
  w.ledger.recordReconcileFinished(A);
  if (shape.savedSince) save(w, COPY, C4, C3);
  const carries = shape.savedSince ? C4 : C3;
  const before = w.ledger.identity.findings.length;
  read(w, COPY, carries, "OD");
  if (shape.second) read(w, COPY, carries, "OE");
  sendCreate(w, COPY, carries, "OD");
  if (shape.second) sendCreate(w, COPY, carries, "OE");
  return w.ledger.identity.findings.slice(before).map((finding) => finding.clause);
}

test("seed 4483: the adopted copy's later save, offered and forgotten by the reconcile, is sent as a create after the rule", () => {
  assert.deepEqual(clauses(), []);
});

for (const [name, shape] of [
  ["the reconcile never offered that save", { offered: "no" }],
  ["it was offered at another path", { offered: "elsewhere" }],
  ["the offer was not of queued work", { offered: "not queued work" }],
  ["the device had no answer to the offer", { answered: false }],
  ["no rule covered the path", { rule: false }],
  ["a second create after one release", { second: true }],
] as [string, Shape][]) {
  test(`still reported: ${name}`, () => {
    assert.ok(clauses(shape).includes("G4:no-provenance"));
  });
}
