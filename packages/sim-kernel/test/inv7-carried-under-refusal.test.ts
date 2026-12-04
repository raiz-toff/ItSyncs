/**
 * Seed 3023 (device A): a file's move onto `notes/q.md` was refused (`path-collision`) and the refusal
 * stands. With the device down, the user moves that file on and moves another file, with a save of
 * its own, onto the path. The startup scan finds a file where the refused one stood, takes it for
 * that file (decision F2) and withholds it, as FR-044 says of a refused file's content (decision
 * AM). INV-7 `latest-at-quiescence` accepts the moved version there (`carriedVersionWithheld`).
 * Still reported: each of those facts missing.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv7 } from "#src/invariants/device.js";
import { A, C1, C2, C3, F, file, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("notes/q.md");
const FROM = path("notes/from.md");
const ON = path("notes/on.md");

interface Shape {
  /** No move of F onto the path was ever refused. */
  readonly notRefused?: true;
  readonly ended?: true;
  /** The device had recorded the save before it went down. */
  readonly recorded?: true;
  readonly local?: typeof C1;
  readonly bound?: typeof P;
  readonly boundFile?: typeof F;
  /** The user moved the file on again. */
  readonly movedOn?: true;
  /** The refused file never was at the path: its refused move is onto another one. */
  readonly refusedAt?: typeof P;
}

function world(shape: Shape = {}): World {
  const w = new World();
  const target = shape.refusedAt ?? Q;
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: target, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: F,
    path: target,
    base: R1,
    contentHash: null,
  });
  if (!shape.notRefused) w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
  const save = () =>
    w.ledger.recordUserSave({
      device: A,
      path: FROM,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  if (shape.recorded) {
    save();
    w.ledger.recordVaultRead({ device: A, path: FROM, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: FROM },
    });
  }
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  if (!shape.recorded) save();
  w.ledger.recordUserMove({ device: A, fromPath: target, toPath: ON, leavesSyncedSet: false });
  w.ledger.recordUserMove({ device: A, fromPath: FROM, toPath: Q, leavesSyncedSet: false });
  if (shape.ended) for (const cause of w.ledger.log.causes) w.ledger.endCause(cause);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  if (shape.movedOn) {
    const toPath = path("notes/further.md");
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath, leavesSyncedSet: false });
  }
  w.dev(A).files = [{ path: Q, contentHash: shape.local ?? C2 }];
  w.dev(A).bindings = [{ file: shape.boundFile ?? F, path: shape.bound ?? Q, baseHash: C1 }];
  return w;
}

const latest = (w: World): string[] =>
  checkInv7(w.state, w.ledger)
    .filter((f) => f.clause === "latest-at-quiescence" && f.message.includes(C2))
    .map((f) => f.message);

describe("INV-7: bytes moved unobserved onto a refused file's path (decisions F2 and AM)", () => {
  test("accepted while the refusal stands", () => {
    assert.deepEqual(latest(world()), []);
  });
});

describe("INV-7: still reported", () => {
  const cases: readonly (readonly [string, Shape])[] = [
    ["no refusal", { notRefused: true }],
    ["a refusal that ended", { ended: true }],
    ["a refusal at another path", { refusedAt: path("notes/elsewhere.md") }],
    ["other bytes there", { local: C3 }],
    ["a version the device had recorded", { recorded: true }],
    ["the refused file bound elsewhere", { bound: ON }],
    ["another file bound there", { boundFile: file("G") }],
    ["a file moved on since", { movedOn: true }],
  ];
  for (const [name, shape] of cases) {
    test(name, () => {
      assert.equal(latest(world(shape)).length, 1);
    });
  }
});
