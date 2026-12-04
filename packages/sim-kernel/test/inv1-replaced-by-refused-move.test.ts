/**
 * INV-1 and owner decision Q (2026-11-23, seed 364): device A's user moved F onto Q, where synced
 * file G was, replacing G's bytes locally. The server refused the move (`path-collision`), so A
 * keeps F at Q with its blocked item (FR-044, owner decision B2) and binds G there as holding no
 * content (`unheld`). G's absence is then explained as a never-held file's is: the refused file
 * occupies the path the server gives it (`waitsForPath`, `occupiedBy` in
 * invariants/convergence.ts). No checker rule was added for the decision; these tests pin that
 * the existing rule accepts exactly this and nothing near it.
 */
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/index.js";
import {
  A,
  assertClean,
  assertFinding,
  C1,
  C2,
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

function replaced(options: { held?: boolean; item?: boolean } = {}): World {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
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
  w.syncDevices();
  const a = w.dev(A);
  a.files = [{ path: Q, contentHash: C1 }];
  a.bindings = [
    { file: F, path: Q, baseHash: C1 },
    options.held === true
      ? { file: G, path: Q, baseHash: C2 }
      : { file: G, path: Q, baseHash: C2, unheld: true },
  ];
  if (options.item !== false) {
    a.items.push({ kind: "blocked", path: Q, file: F, contentHash: null, targetPath: null });
  }
  return w;
}

const ofG = (w: World) =>
  checkInv1(w.state, w.ledger).filter(
    (f) => f.message.startsWith("device A") && f.message.includes("file G"),
  );

describe("INV-1: a file replaced by a refused move waits for its path (owner decision Q)", () => {
  test("the replaced file, bound with no content held, is explained by the refused file's item", () => {
    assertClean(ofG(replaced()));
  });

  test("near miss: a replaced file the device still claims to hold is reported", () => {
    assertFinding(ofG(replaced({ held: true })), "INV-1", "device:content", /file G holds/);
  });

  test("near miss: with no blocked item for the refused move, nothing explains it", () => {
    assertFinding(ofG(replaced({ item: false })), "INV-1", "device:content", /reports no item/);
  });

  test("near miss: once the user's fix of the path is acknowledged, the file must be fetched", () => {
    const w = replaced();
    w.decide(A, "O3", "move", "committed", { file: F, path: P });
    assertFinding(ofG(w), "INV-1", "device:content", /recorded cause has ended/);
  });

  test("near miss: the server holds the replaced file elsewhere, so the path does not explain it", () => {
    const w = replaced();
    w.commit({ op: "OGM", rev: "RGM", kind: "move", hash: C2, file: G, path: P });
    assertFinding(ofG(w), "INV-1", "device:path", /file G is at/);
  });
});
