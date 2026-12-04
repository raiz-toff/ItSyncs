/**
 * INV-1, checker audit D finding 2, the decided side of `audit-refused-file-bound-elsewhere.test.ts`
 * (decision BA): the user moved the refused file on from Q to R and the device SENT that move, and
 * the server answered it `move-stale`. The item stays at Q while F stands at R: nothing is reported.
 * A move answered for another path, or another file, does not count.
 */
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  C1,
  F,
  file,
  op,
  P,
  path,
  R1,
  World,
} from "./invariant-fixtures.js";

const Q = path("notes/q.md");
const R = path("notes/r.md");
const S = path("notes/s.md");

function world(answered: { file: typeof F; path: typeof R } | null): World {
  const w = new World();
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: F,
    path: Q,
    base: R1,
    contentHash: null,
  });
  w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: R, leavesSyncedSet: false });
  if (answered !== null) {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OM2"),
      kind: "move",
      file: answered.file,
      path: answered.path,
      base: R1,
      contentHash: null,
    });
    w.decide(A, "OM2", "move", "move-stale", { file: null, path: null });
  }
  const a = w.dev(A);
  a.files = [{ path: R, contentHash: C1 }];
  a.bindings = [{ file: F, path: R, baseHash: C1 }];
  a.items.push({ kind: "blocked", path: Q, file: F, contentHash: null, targetPath: null });
  return w;
}

const onA = (w: World) =>
  checkInv1(w.state, w.ledger).filter((f) => f.message.startsWith("device A"));

describe("INV-1: a refused file bound away from its refused path (checker audit D finding 2)", () => {
  test("the later move to R was sent and answered move-stale", () => {
    assertClean(onA(world({ file: F, path: R })));
  });

  test("near miss: the answered move was to another path", () => {
    assertFinding(onA(world({ file: F, path: S })), "INV-1", "device:path", /file F is at/);
  });

  test("near miss: the answered move was of another file", () => {
    assertFinding(onA(world({ file: file("H"), path: R })), "INV-1", "device:path", /file F is at/);
  });
});
