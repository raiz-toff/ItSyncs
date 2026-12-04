/**
 * FR-130 with decision F carried to a running device (user-choices seed 941, device C). The user
 * deletes F at P and saves a new file there before A's delete check runs; the check finds that file,
 * so A queues no delete. The user then moves it to M, A queues that move as F's, reads the file at M and
 * records it as an edit of F. The new file continues F, and the move is F's.
 *
 * Still reported: the check found the path empty or other bytes; A queued no move, one to another
 * path, or one of another file; the user moved the file on again; A crashed since the delete.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, C2, C3, F, file, op, P, path, R1, World } from "./invariant-fixtures.js";

const G = file("G");
const M = path("todo.md");
const N = path("daily/b.md");

interface Shape {
  readonly found?: typeof C2 | null;
  /** What the device queues its move for, and to where; null when it queues none. */
  readonly queued?: { readonly of?: typeof F; readonly to?: typeof M } | null;
  readonly movedOn?: boolean;
  readonly crash?: boolean;
}

function run(shape: Shape = {}): string[] {
  const { found = C2, queued = {}, movedOn = false, crash = false } = shape;
  const w = new World();
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultHash({ device: A, path: P, contentHash: found });
  if (crash) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordDeviceRestart(A);
  }
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: M, leavesSyncedSet: false });
  if (queued !== null) {
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [queued.of ?? F],
      queued: [],
      kind: "move",
      toPaths: [queued.to ?? M],
    });
  }
  if (movedOn)
    w.ledger.recordUserMove({ device: A, fromPath: M, toPath: N, leavesSyncedSet: false });
  const at = movedOn ? N : M;
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C2,
    target: { file: F, path: at },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: F,
    path: M,
    base: R1,
    contentHash: null,
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("seed 941: the new file the check found, moved on and recorded where it went", () => {
  assert.deepEqual(run(), []);
});

for (const [name, shape] of [
  ["the check found the path empty", { found: null }],
  ["the check found other bytes", { found: C3 }],
  ["the device queued no move", { queued: null }],
  ["it queued one to another path", { queued: { to: N } }],
  ["it queued one of another file", { queued: { of: G } }],
  ["the user moved the file on again", { movedOn: true }],
  ["the device crashed since the delete", { crash: true }],
] as [string, Shape][]) {
  test(`still reported: ${name}`, () => {
    assert.ok(run(shape).includes("G3:conflicting-link"), JSON.stringify(run(shape)));
  });
}
