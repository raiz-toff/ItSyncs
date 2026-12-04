/**
 * INV-1, seed 360 (mixed, 20 actions, device A). A's queued create of file K vanished while A was
 * down (the user moved it on), so the create is still sent and K is bound as missing at its path
 * (owner decision F). A pull then wrote another server file G at that same path, so the bytes there
 * are G's. They are not K's content: the missing item for K, explained by the unobserved move,
 * explains the content difference, as the bytes belong to another live file bound at that path.
 *
 * Still reported: no missing item; a missing item with no accepted cause; bytes at the path that no
 * other binding there accounts for.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, C1, C2, F, file, P, path, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const G = file("G");

/**
 * The user moves F from P to Q on A, while A is down unless `unobserved` is false, and G is created
 * at P on the server. A binds both F (reported missing) and G at P, and P holds G's bytes.
 */
function missingUnderG(
  w: World,
  options: { unobserved?: boolean; missingItem?: boolean; gBase?: typeof C2 } = {},
): void {
  const { unobserved = true, missingItem = true, gBase = C2 } = options;
  if (unobserved) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  if (unobserved) {
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
  }
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: P });
  const a = w.dev(A);
  a.files = [{ path: P, contentHash: C2 }];
  a.bindings = [
    { file: F, path: P, baseHash: C1 },
    { file: G, path: P, baseHash: gBase },
  ];
  if (missingItem) a.items.push({ kind: "missing", path: P, file: F, contentHash: null });
}

function contentOfF(w: World): string[] {
  return checkInv1(w.state, w.ledger)
    .filter((f) => f.clause === "device:content" && f.message.includes(`file ${F} `))
    .map((f) => f.message);
}

describe("INV-1: a missing file's path holds another bound file's bytes (seed 360)", () => {
  test("accepted: the missing item explains the content difference", () => {
    const w = new World();
    missingUnderG(w);
    assert.deepEqual(contentOfF(w), []);
  });

  test("still reported: no missing item", () => {
    const w = new World();
    missingUnderG(w, { missingItem: false });
    assert.equal(contentOfF(w).length, 1);
  });

  test("still reported: a missing item with no accepted cause", () => {
    const w = new World();
    missingUnderG(w, { unobserved: false });
    assert.equal(contentOfF(w).length, 1);
  });

  test("still reported: bytes at the path that no other binding there accounts for", () => {
    const w = new World();
    missingUnderG(w, { gBase: C1 });
    assert.equal(contentOfF(w).length, 1);
  });
});
