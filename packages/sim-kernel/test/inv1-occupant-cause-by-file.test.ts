/**
 * INV-1 `device:path` and `device:content`, decision BA (2026-11-28; seeds 641 at 169 actions and
 * 453 at 220): A's move of F onto Q was refused (`path-collision`), so A keeps its blocked item at
 * Q. The user then moved F again, to R; that move was answered `move-stale`, so the item stays at Q
 * while the file F is bound, and stands, at R. The server gave R to file G, which A holds at G_OLD
 * and reports as blocked with the target R. The cause the ledger recorded names F and carries the
 * path Q, not R: the checker matches the occupant's cause by file, as `causeNames` does, when the
 * cause names the file that stands at the waited path.
 *
 * Still reported: a cause naming a file bound at another path than the waited one or at none,
 * another file standing at the waited path, no local file there, a refusal that has ended, and a
 * waiting file whose item names no target or that reports no item.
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
  F,
  file,
  op,
  path,
  R1,
  World,
} from "./invariant-fixtures.js";

const Q = path("notes/q.md");
const R = path("notes/r.md");
const G = file("G");
const G_OLD = path("notes/g-old.md");
const ELSEWHERE = path("notes/elsewhere.md");

interface Options {
  /** The path F is bound at (default R). */
  readonly bound?: typeof R;
  readonly localAtR?: boolean;
  readonly item?: { readonly targetPath: typeof R | null } | null;
}

function moved(options: Options = {}): World {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: G_OLD });
  w.syncDevices();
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
  w.commit({ op: "OGM", rev: "RGM", kind: "move", hash: C2, file: G, path: R });
  w.syncDevices();
  const a = w.dev(A);
  a.files = [{ path: G_OLD, contentHash: C2 }];
  if (options.localAtR !== false) a.files.push({ path: R, contentHash: C1 });
  a.bindings = [
    { file: F, path: options.bound ?? R, baseHash: C1 },
    { file: G, path: G_OLD, baseHash: C2 },
  ];
  a.items.push({ kind: "blocked", path: Q, file: F, contentHash: null, targetPath: null });
  const item = options.item === undefined ? { targetPath: R } : options.item;
  if (item !== null) {
    a.items.push({ kind: "blocked", path: G_OLD, file: G, contentHash: null, ...item });
  }
  return w;
}

const ofG = (w: World) =>
  checkInv1(w.state, w.ledger).filter(
    (f) => f.message.startsWith("device A") && f.message.includes("file G"),
  );

describe("INV-1: the occupant's cause is matched by file (decision BA)", () => {
  test("the cause names F, F is bound and stands at R, and G waits for R", () => {
    assertClean(ofG(moved()));
  });
});

describe("INV-1: still reported", () => {
  test("the cause's file is bound at another path than the waited one", () => {
    assertFinding(ofG(moved({ bound: ELSEWHERE })), "INV-1", "device:path", /file G is at/);
  });

  test("the cause's file has no binding", () => {
    const w = moved();
    w.dev(A).bindings = w.dev(A).bindings.filter((b) => b.file !== F);
    assertFinding(ofG(w), "INV-1", "device:path", /file G is at/);
  });

  test("another file than the cause's stands bound at the waited path", () => {
    const w = moved();
    w.dev(A).bindings = w
      .dev(A)
      .bindings.map((b) => (b.file === F ? { ...b, file: file("H"), baseHash: C3 } : b));
    assertFinding(ofG(w), "INV-1", "device:path", /file G is at/);
  });

  test("no local file at the waited path", () => {
    assertFinding(ofG(moved({ localAtR: false })), "INV-1", "device:path", /file G is at/);
  });

  test("the waiting file's item names no target", () => {
    assertFinding(
      ofG(moved({ item: { targetPath: null } })),
      "INV-1",
      "device:path",
      /file G is at/,
    );
  });

  test("the waiting file reports no item", () => {
    assertFinding(ofG(moved({ item: null })), "INV-1", "device:path", /file G is at/);
  });

  test("the refusal has ended", () => {
    const w = moved();
    for (const cause of w.ledger.log.causes) w.ledger.endCause(cause);
    assertFinding(ofG(w), "INV-1", "device:path", /file G is at/);
  });
});
