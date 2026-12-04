/**
 * INV-1 `device:path` and `device:content` (seed 2289 at 238 actions, device B). A reconcile offered
 * the local file at T and the server answered `held-local`: the device keeps that file, sends nothing
 * for it and never overwrites it (FR-074). The server then moved file G to T and edited it. The device
 * cannot place G at T, keeps G at its old path with its old content, and reports a blocked item for G
 * with the target T beside the held item (rule 2a). The cause is the `held-local` outcome at T.
 *
 * Still reported: other bytes at T than the held ones, no file at T, a held outcome at another path,
 * of another device or of an earlier epoch, an outcome the user's own save over the file ended, a
 * device that reports no held item, and a waiting file whose item names no target or another one.
 */
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C2,
  C3,
  C4,
  E2,
  file,
  path,
  World,
} from "./invariant-fixtures.js";

const T = path("daily/t.md");
const G = file("G");
const G_OLD = path("notes/g-old.md");
const ELSEWHERE = path("notes/elsewhere.md");

interface Options {
  /** The path the held outcome names (default T). */
  readonly heldAt?: typeof T;
  /** The device the outcome was given to (default A). */
  readonly heldOn?: typeof A;
  readonly targetPath?: typeof T | null;
}

/** A holds C3 at T as a held item; the server moved G to T and gave it C4; A keeps G at G_OLD with C2. */
function waiting(options: Options = {}): World {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: G_OLD });
  w.syncDevices();
  const heldAt = options.heldAt ?? T;
  w.heldItem(options.heldOn ?? A, "OH", heldAt, C3);
  w.commit({ op: "OGM", rev: "RGM", kind: "move", hash: C2, file: G, path: T });
  w.commit({ op: "OGE", rev: "RGE", kind: "edit", hash: C4, file: G, path: T });
  w.syncDevices();
  const a = w.dev(A);
  a.files = [
    { path: G_OLD, contentHash: C2 },
    { path: T, contentHash: C3 },
  ];
  a.bindings = a.bindings.map((b) => (b.file === G ? { file: G, path: G_OLD, baseHash: C2 } : b));
  a.items = a.items.filter((item) => item.kind === "held");
  if (options.heldOn === B) a.items.push({ kind: "held", path: T, file: null, contentHash: C3 });
  const targetPath = options.targetPath === undefined ? T : options.targetPath;
  a.items.push({ kind: "blocked", path: G_OLD, file: G, contentHash: null, targetPath });
  return w;
}

const ofG = (w: World) =>
  checkInv1(w.state, w.ledger).filter(
    (f) => f.message.startsWith("device A") && f.message.includes("file G"),
  );

describe("INV-1: a held file occupies the path a server file waits for (seed 2289)", () => {
  test("the held file stands at T with the held bytes, and G waits for T", () => {
    assertClean(ofG(waiting()));
  });
});

describe("INV-1: still reported", () => {
  test("the file at T holds other bytes than the held item names", () => {
    const w = waiting();
    w.dev(A).files = w.dev(A).files.map((f) => (f.path === T ? { ...f, contentHash: C2 } : f));
    assertFinding(ofG(w), "INV-1", "device:path", /file G is at/);
  });

  test("no local file at T", () => {
    const w = waiting();
    w.dev(A).files = w.dev(A).files.filter((f) => f.path !== T);
    assertFinding(ofG(w), "INV-1", "device:path", /file G is at/);
  });

  test("the held outcome names another path", () => {
    assertFinding(ofG(waiting({ heldAt: ELSEWHERE })), "INV-1", "device:path", /file G is at/);
  });

  test("the held outcome was given to another device", () => {
    assertFinding(ofG(waiting({ heldOn: B })), "INV-1", "device:path", /file G is at/);
  });

  test("the held outcome was decided under an earlier epoch", () => {
    const w = waiting();
    w.state.server.currentEpoch = E2;
    assertFinding(ofG(w), "INV-1", "device:path", /file G is at/);
  });

  test("the user saved over the held file, which ended the outcome", () => {
    const w = waiting();
    w.ledger.recordUserSave({
      device: A,
      path: T,
      contentHash: C4,
      derivedFromHash: C3,
      priorLocalHash: C3,
    });
    assertFinding(ofG(w), "INV-1", "device:path", /file G is at/);
  });

  test("the device reports no held item", () => {
    const w = waiting();
    w.dev(A).items = w.dev(A).items.filter((item) => item.kind !== "held");
    assertFinding(ofG(w), "INV-1", "device:path", /file G is at/);
  });

  test("the waiting file's item names no target", () => {
    assertFinding(ofG(waiting({ targetPath: null })), "INV-1", "device:path", /file G is at/);
  });

  test("the waiting file's item names another target", () => {
    assertFinding(ofG(waiting({ targetPath: ELSEWHERE })), "INV-1", "device:path", /file G is at/);
  });
});
