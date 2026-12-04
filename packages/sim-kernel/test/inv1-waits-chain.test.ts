/**
 * INV-1, seeds 191 and 529: a held file whose target is kept by a file that itself waits. A moved F
 * onto Q and the server refused it as `path-collision`, so A keeps F at Q (FR-044). The server
 * moved G, which A holds at G_OLD, to Q, and then moved H, which A holds at H_OLD, to G_OLD. G
 * cannot go to Q until the user fixes F, and H cannot go to G_OLD until G has left it, so both
 * wait for the same refusal and each reports its own blocked item naming the path it waits for.
 * A chain that reaches no standing refusal, a cycle, a link whose file reports no item, a link
 * with no local file, and a link the server has elsewhere stay reported.
 */
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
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
  P,
  path,
  R1,
  World,
} from "./invariant-fixtures.js";

const Q = path("notes/b.md");
const G = file("G");
const H = file("H");
const G_OLD = path("notes/c.md");
const H_OLD = path("notes/h.md");
const ELSEWHERE = path("notes/r.md");

type Item = { path: VaultPath; targetPath: VaultPath | null } | null;

function chain(options: { refused?: boolean; g?: Item; h?: Item } = {}): World {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: G_OLD });
  w.commit({ op: "OH", rev: "RH", kind: "create", hash: C3, file: H, path: H_OLD });
  w.syncDevices();
  w.commit({ op: "OGM", rev: "RGM", kind: "move", hash: C2, file: G, path: Q });
  w.commit({ op: "OHM", rev: "RHM", kind: "move", hash: C3, file: H, path: G_OLD });
  if (options.refused !== false) {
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
  }
  w.syncDevices();
  w.dev(A).files = [
    { path: Q, contentHash: C1 },
    { path: G_OLD, contentHash: C2 },
    { path: H_OLD, contentHash: C3 },
  ];
  w.dev(A).bindings = [
    { file: F, path: Q, baseHash: C1 },
    { file: G, path: G_OLD, baseHash: C2 },
    { file: H, path: H_OLD, baseHash: C3 },
  ];
  w.dev(A).items.push({ kind: "blocked", path: Q, file: F, contentHash: null, targetPath: null });
  const g = options.g === undefined ? { path: G_OLD, targetPath: Q } : options.g;
  const h = options.h === undefined ? { path: H_OLD, targetPath: G_OLD } : options.h;
  if (g !== null) w.dev(A).items.push({ kind: "blocked", file: G, contentHash: null, ...g });
  if (h !== null) w.dev(A).items.push({ kind: "blocked", file: H, contentHash: null, ...h });
  return w;
}

const onA = (w: World) =>
  checkInv1(w.state, w.ledger).filter((f) => f.message.startsWith("device A"));
const about = (w: World, name: string) => onA(w).filter((f) => f.message.includes(`file ${name}`));

describe("INV-1: a file waiting for a path kept by a file that itself waits for a refused path", () => {
  test("each file of the chain is exempt through its own item while the refusal at the end stands", () => {
    assertClean(onA(chain()));
  });

  test("near miss: a chain that ends at no refusal is reported for every file on it", () => {
    const w = chain({ refused: false });
    assertFinding(about(w, "G"), "INV-1", "device:path", /file G is at notes\/c/);
    assertFinding(about(w, "H"), "INV-1", "device:path", /file H is at notes\/h/);
  });

  test("near miss: once the refused file's fix is acknowledged, the whole chain is reported", () => {
    const w = chain();
    w.decide(A, "O3", "move", "committed", { file: F, path: P });
    assertFinding(about(w, "G"), "INV-1", "device:path", /recorded cause has ended/);
    assertFinding(about(w, "H"), "INV-1", "device:path", /file H is at notes\/h/);
  });

  test("near miss: two files that wait for each other's paths reach no refusal", () => {
    // The server swapped G and H; F's refusal at Q stands but is on neither file's way.
    const w = chain({ g: { path: G_OLD, targetPath: H_OLD } });
    w.commit({ op: "OGS", rev: "RGS", kind: "move", hash: C2, file: G, path: H_OLD });
    assertFinding(about(w, "G"), "INV-1", "device:path", /file G is at notes\/c/);
    assertFinding(about(w, "H"), "INV-1", "device:path", /file H is at notes\/h/);
  });

  test("near miss: when the file kept at the target reports no item, the file behind it is not exempt", () => {
    const w = chain({ g: null });
    assertFinding(about(w, "H"), "INV-1", "device:path", /file H is at notes\/h/);
  });

  test("near miss: when the file kept at the target names no target, the file behind it is not exempt", () => {
    const w = chain({ g: { path: G_OLD, targetPath: null } });
    assertFinding(about(w, "H"), "INV-1", "device:path", /file H is at notes\/h/);
  });

  test("near miss: with no local file at the middle path, nothing keeps the last file waiting", () => {
    const w = chain();
    w.dev(A).files = w.dev(A).files.filter((f) => f.path !== G_OLD);
    assertFinding(about(w, "H"), "INV-1", "device:path", /file H is at notes\/h/);
  });

  test("near miss: with no local file at the refused path, the chain reaches nothing", () => {
    const w = chain();
    w.dev(A).files = w.dev(A).files.filter((f) => f.path !== Q);
    assertFinding(about(w, "H"), "INV-1", "device:path", /file H is at notes\/h/);
  });

  test("near miss: once the server has the middle file elsewhere, it no longer waits for the refused path", () => {
    const w = chain();
    w.commit({ op: "OGR", rev: "RGR", kind: "move", hash: C2, file: G, path: ELSEWHERE });
    assertFinding(about(w, "G"), "INV-1", "device:path", /file G is at notes\/c/);
    assertFinding(about(w, "H"), "INV-1", "device:path", /file H is at notes\/h/);
  });

  test("near miss: a middle file the device does not keep bound at the path keeps nobody waiting", () => {
    const w = chain();
    const D_MD = path("notes/d.md");
    w.dev(A).bindings = w.dev(A).bindings.map((b) => (b.file === G ? { ...b, path: D_MD } : b));
    assertFinding(about(w, "H"), "INV-1", "device:path", /file H is at notes\/h/);
  });
});
