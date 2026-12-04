/**
 * FR-066 (user-choices seed 303, device B). The user moved F's file to X on device A, a move A never took
 * in, so for the ledger the file at X is a new one. The server has F at X too, with those bytes, when A
 * runs a cold-start reconcile, which drops every binding: it binds the untouched file at X to F by matching
 * bytes. So what the user saves there afterwards is an edit of F.
 *
 * Still reported: no reconcile, one that never finished; the server has F elsewhere, with other bytes, or
 * came to X only after the reconcile began; A found other bytes at X, or never looked; another file's save.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, C2, C3, C4, F, op, P, path, rev, World } from "./invariant-fixtures.js";

const X = path("notes/x.md");
const Y = path("todo.md");

interface Shape {
  readonly reconcile?: boolean;
  readonly finished?: boolean;
  readonly serverAt?: typeof X;
  readonly serverBytes?: typeof C1;
  readonly serverLate?: boolean;
  readonly found?: typeof C1 | null;
  readonly savedAt?: typeof X;
}

function run(shape: Shape = {}): string[] {
  const { reconcile = true, finished = true, serverAt = X, serverBytes = C1 } = shape;
  const { serverLate = false, savedAt = X } = shape;
  const w = new World();
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: X, leavesSyncedSet: false });
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  const server = () =>
    w.commit({
      op: "OW",
      rev: "R2",
      kind: "move",
      hash: serverBytes,
      path: serverAt,
      origin: "web",
    });
  if (!serverLate) server();
  if (reconcile) w.ledger.recordReconcileStarted(A);
  if (serverLate) server();
  const found = shape.found === undefined ? C1 : shape.found;
  if (found !== null) w.ledger.recordVaultHash({ device: A, path: X, contentHash: found });
  if (reconcile && finished) w.ledger.recordReconcileFinished(A);
  w.ledger.recordUserSave({
    device: A,
    path: savedAt,
    contentHash: C2,
    derivedFromHash: savedAt === X ? C1 : null,
    priorLocalHash: savedAt === X ? C1 : null,
  });
  w.ledger.recordVaultRead({ device: A, path: savedAt, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C2,
    target: { file: F },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: null,
    base: rev("R2"),
    contentHash: C2,
  });
  return w.ledger.identity.findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
}

test("user-choices seed 303: the save of the file the reconcile bound by its bytes", () => {
  assert.deepEqual(run(), []);
});

for (const [name, shape] of [
  ["no reconcile", { reconcile: false }],
  ["a reconcile that never finished", { finished: false }],
  ["the server has the file elsewhere", { serverAt: Y }],
  ["the server has other bytes", { serverBytes: C3 }],
  ["the file came there after the reconcile began", { serverLate: true }],
  ["the device found other bytes there", { found: C4 }],
  ["the device never looked there", { found: null }],
  ["another file's save", { savedAt: Y }],
] as [string, Shape][]) {
  test(`still reported: ${name}`, () => {
    assert.deepEqual(run(shape), ["G3:conflicting-link"]);
  });
}
