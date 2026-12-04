/**
 * Decision F2 at a start (user-choices seed 132, device B). While A is down the user moves F's file from P
 * to X and starts a new file at Q. A starts, and before its startup scan looks at P the user moves the new
 * file there. The scan finds it at the path A binds F to and records it as F's edit, as it would have had
 * the file arrived just before the start: the moved-in file continues F.
 *
 * Still reported: A looked at P before the file arrived, or found other bytes there first; A crashed since;
 * F's file was still at P; A already knew the new file; the new file was moved elsewhere.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, C2, C3, F, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("daily/b.md");
const X = path("todo.md");

interface Shape {
  readonly looked?: typeof C2 | null;
  readonly foundFirst?: typeof C2;
  readonly crash?: boolean;
  readonly stays?: boolean;
  readonly known?: boolean;
  readonly movedTo?: typeof P;
}

function run(shape: Shape = {}): string[] {
  const { looked, foundFirst, movedTo = P } = shape;
  const w = new World();
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  if (shape.stays !== true) {
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: X, leavesSyncedSet: false });
  }
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  if (shape.known === true) {
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: Q },
    });
  }
  if (looked !== undefined) {
    w.ledger.recordVaultHash({ device: A, path: P, contentHash: looked });
  }
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: movedTo, leavesSyncedSet: false });
  if (shape.crash === true) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordDeviceRestart(A);
  }
  w.ledger.recordVaultHash({ device: A, path: P, contentHash: foundFirst ?? C2 });
  w.ledger.recordVaultRead({ device: A, path: movedTo, contentHash: C2 });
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
    base: R1,
    contentHash: C2,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("user-choices seed 132: the file moved there before the startup scan looked is F's edit", () => {
  assert.deepEqual(run(), []);
});

for (const [name, shape] of [
  ["A had looked there and found nothing", { looked: null }],
  ["A found other bytes there first", { foundFirst: C3 }],
  ["A crashed since", { crash: true }],
  ["F's file stayed at P", { stays: true }],
  ["A already knew the new file", { known: true }],
  ["the new file went elsewhere", { movedTo: path("inbox.md") }],
] as [string, Shape][]) {
  test(`still reported: ${name}`, () => {
    assert.ok(run(shape).includes("G3:conflicting-link"), JSON.stringify(run(shape)));
  });
}
