/**
 * INV-1, checker audit D finding 3, more of the decided side of
 * `audit-waiting-file-any-difference.test.ts`: two ways the waiting file G has no content of its own
 * on the disk, so the bytes at its bound path, or their absence, are not its difference.
 *
 * 1. Rule 2a (FR-050, decision B): the device bound G where another local file stood, holding none of
 *    G's content and never acknowledged (`unheld`). The occupier's bytes, a user's save of another
 *    file, stay (seeds 2, 72; the local file gone afterwards: seeds 73, 83).
 * 2. Data-model 3.2 `localOrder`: another live file H is bound at the same path and the bytes there
 *    are H's base (seed 21).
 *
 * The near misses keep the audit's wrong behaviours reported: a binding that once held G with bytes
 * nobody accounts for, a never-held binding over bytes nobody saved, a second binding whose base is not the local bytes, and a second binding of a
 * file the server does not have live.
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
const H = file("H");
const G_OLD = path("notes/g-old.md");
const H_PATH = path("notes/h.md");

function waiting(): World {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: G_OLD });
  w.syncDevices();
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
    { path: G_OLD, contentHash: C4 },
  ];
  a.bindings = [
    { file: F, path: Q, baseHash: C1 },
    { file: G, path: G_OLD, baseHash: C2, unheld: true },
  ];
  a.items = [
    { kind: "blocked", path: Q, file: F, contentHash: null, targetPath: null },
    { kind: "blocked", path: G_OLD, file: G, contentHash: null, targetPath: Q },
  ];
  return w;
}

/** G is bound, held, at G_OLD, and live file H is bound there too with base `hBase`. */
function sharing(hBase: typeof C4, hLive: boolean): World {
  const w = waiting();
  if (hLive) w.commit({ op: "OH", rev: "RH", kind: "create", hash: C4, file: H, path: H_PATH });
  const a = w.dev(A);
  a.bindings = [
    { file: F, path: Q, baseHash: C1 },
    { file: G, path: G_OLD, baseHash: C2 },
    { file: H, path: G_OLD, baseHash: hBase },
  ];
  return w;
}

const ofG = (w: World) =>
  checkInv1(w.state, w.ledger).filter(
    (f) => f.message.startsWith("device A") && f.message.includes("file G"),
  );

describe("INV-1: a waiting file with no content of its own at its bound path (checker audit D finding 3)", () => {
  test("rule 2a: G was never held, and the occupier's bytes stand at G's binding", () => {
    const w = waiting();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C4,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    assertClean(ofG(w));
  });

  test("near miss: G was never held, and the bytes at its binding are ones nobody saved", () => {
    assertFinding(ofG(waiting()), "INV-1", "device:content", /file G holds/);
  });

  test("rule 2a: G was never held, and nothing is left at G's binding", () => {
    const w = waiting();
    const a = w.dev(A);
    a.files = a.files.filter((f) => f.path !== G_OLD);
    assertClean(ofG(w));
  });

  test("near miss: G once held content there, and the bytes are nobody's", () => {
    const w = waiting();
    const a = w.dev(A);
    a.bindings = a.bindings.map((b) => (b.file === G ? { file: G, path: G_OLD, baseHash: C2 } : b));
    assertFinding(ofG(w), "INV-1", "device:content", /file G holds/);
  });

  test("near miss: G once held content there, and its local file is gone", () => {
    const w = waiting();
    const a = w.dev(A);
    a.bindings = a.bindings.map((b) => (b.file === G ? { file: G, path: G_OLD, baseHash: C2 } : b));
    a.files = a.files.filter((f) => f.path !== G_OLD);
    assertFinding(ofG(w), "INV-1", "device:local-absent", /file G has a binding but no local file/);
  });

  test("localOrder: live file H is bound at G's path and the bytes there are H's base", () => {
    assertClean(ofG(sharing(C4, true)));
  });

  test("near miss: H is bound at G's path but its base is not the bytes there", () => {
    assertFinding(ofG(sharing(C3, true)), "INV-1", "device:content", /file G holds/);
  });

  test("near miss: H is bound at G's path with those bytes as base, but H is not live", () => {
    assertFinding(ofG(sharing(C4, false)), "INV-1", "device:content", /file G holds/);
  });
});
