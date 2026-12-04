/**
 * AUDIT: expected to FAIL on this branch.
 *
 * Target: `occupiesTarget` as used by `blockedCauseProblem` in
 * packages/sim-kernel/src/invariants/convergence.ts (`standing.some((cause) => occupies(cause) ||
 * ...)` returns null for every kind of difference of the item's own file), commit bd5f6a7, widened
 * by e218f53 and e45b041.
 *
 * Set-up (honest so far, rule 2a): A's move of F onto Q was refused and F stands, blocked, at Q.
 * The server has G at Q; A holds G at G_OLD with G's content C2 and reports G blocked with
 * targetPath Q. The only thing the occupied target stops is placing G at Q.
 *
 * Wrong behaviour 1: A's local file of G at G_OLD holds bytes (C3) that are no revision of G and
 * that no user ever saved: the device overwrote or corrupted it. The server's G still holds C2,
 * committed before the refusal.
 * Wrong behaviour 2: A's local file of G is gone, with no user delete: the device lost it.
 * Both are excused as G "waiting for its target".
 */
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import {
  A,
  assertFinding,
  C1,
  C2,
  C3,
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
  // Another device moved G to Q; the commit comes before A's move of F is refused.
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

const ofG = (w: World) => {
  const found = checkInv1(w.state, w.ledger).filter(
    (f) => f.message.startsWith("device A") && f.message.includes("file G"),
  );
  console.log("INV-1 findings on A for G:", JSON.stringify(found));
  return found;
};

describe("AUDIT INV-1: a file waiting for an occupied target is excused every difference", () => {
  test("its local file holds bytes nobody saved and no revision has", () => {
    const w = waiting();
    const a = w.dev(A);
    a.files = a.files.map((f) => (f.path === G_OLD ? { ...f, contentHash: C3 } : f));
    assertFinding(ofG(w), "INV-1", "device:content", /file G holds/);
  });

  test("its local file is gone and the user never deleted it", () => {
    const w = waiting();
    const a = w.dev(A);
    a.files = a.files.filter((f) => f.path !== G_OLD);
    assertFinding(ofG(w), "INV-1", "device:local-absent", /file G has a binding but no local file/);
  });
});
