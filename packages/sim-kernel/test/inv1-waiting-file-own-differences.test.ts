/**
 * INV-1, checker audit D finding 3, the decided side of `audit-waiting-file-any-difference.test.ts`
 * (rule 2a, FR-044): the occupied target stops the device placing the waiting file G there. So G's
 * path difference is explained, and so is stale content G's own line of revisions holds or content
 * the user saved of G on this device; bytes of neither kind are not.
 */
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  C1,
  C2,
  C3,
  C4,
  F,
  file,
  op,
  P,
  path,
  R1,
  World,
} from "./invariant-fixtures.js";

const Q = path("notes/q.md");
const G = file("G");
const G_OLD = path("notes/g-old.md");

function waiting(): World {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: G_OLD });
  w.syncDevices();
  w.ledger.recordSeedFile({ device: A, path: G_OLD, contentHash: C2 });
  w.commit({ op: "OGM", rev: "RGM", kind: "move", hash: C2, file: G, path: Q });
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O2"),
    kind: "move",
    file: F,
    path: Q,
    base: R1,
    contentHash: null,
  });
  w.decide(A, "O2", "move", "path-collision", { file: null, path: null });
  const a = w.dev(A);
  a.files = [
    { path: Q, contentHash: C1 },
    { path: G_OLD, contentHash: C2 },
  ];
  a.bindings = [
    { file: F, path: Q, baseHash: C1 },
    { file: G, path: G_OLD, baseHash: C2 },
  ];
  a.items = [
    { kind: "blocked", path: Q, file: F, contentHash: null, targetPath: null },
    { kind: "blocked", path: G_OLD, file: G, contentHash: null, targetPath: Q },
  ];
  return w;
}

const ofG = (w: World) =>
  checkInv1(w.state, w.ledger).filter(
    (f) => f.message.startsWith("device A") && f.message.includes("file G"),
  );

describe("INV-1: what a file waiting for an occupied target is excused (checker audit D finding 3)", () => {
  test("stale content: the server's G is newer and A holds an earlier revision of G", () => {
    const w = waiting();
    w.commit({ op: "OG2", rev: "RG2", kind: "edit", hash: C3, file: G, path: Q });
    assertClean(ofG(w));
  });

  test("the user saved G on A after the sync and A still holds that save", () => {
    const w = waiting();
    w.ledger.recordUserSave({
      device: A,
      path: G_OLD,
      contentHash: C4,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    const a = w.dev(A);
    a.files = a.files.map((f) => (f.path === G_OLD ? { ...f, contentHash: C4 } : f));
    assertClean(ofG(w));
  });

  test("near miss: bytes no revision of G holds and the user saved only as another file", () => {
    const w = waiting();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C4,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    const a = w.dev(A);
    a.files = a.files.map((f) => (f.path === G_OLD ? { ...f, contentHash: C4 } : f));
    assertFinding(ofG(w), "INV-1", "device:content", /file G holds/);
  });
});
