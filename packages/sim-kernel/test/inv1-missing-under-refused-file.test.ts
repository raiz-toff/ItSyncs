/**
 * INV-1, seed 50 (mixed, 201 actions, device A). The user deletes F at P and the server holds the
 * delete (`delete-held`, FR-074), so A keeps F bound at P with a missing item for the hold
 * (FR-119). The user then moves another synced file G onto P and the server refuses the move
 * (`path-collision`), so G stays bound at P with its blocked item (FR-044), and the user's later
 * saves of G there are held back (decision AM). The bytes at P are that save of G. They are not
 * F's content: the missing item for F, explained by the held delete, explains F's content
 * difference, as the ledger gives the bytes to the refused file G bound at that path.
 *
 * Still reported: no missing item; a missing item with no accepted cause; a hold since resolved;
 * bytes no user saved there after the refusal; the same bytes saved on another device; a save made
 * before the refusal; no blocked item for G; a blocked item at another path; a refusal since ended.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, C3, F, file, hold, op, P, path, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const G = file("G");
const H = hold("H1");

interface Shape {
  /** The server holds the user's delete of F. */
  readonly held?: boolean;
  /** A reports F missing at P. */
  readonly missingItem?: boolean;
  /** When the user saves the bytes found at P, and on which device. */
  readonly save?: "after-refusal" | "before-refusal" | "none";
  readonly saveOn?: DeviceId;
  /** Where A reports G's blocked item, or null for none. */
  readonly blockedAt?: typeof P | null;
  /** The bytes A holds at P. */
  readonly local?: ContentHash;
}

function userSave(w: World, device: DeviceId): void {
  w.ledger.recordUserSave({
    device,
    path: P,
    contentHash: C3,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
}

/**
 * G is a second synced file at Q. On A the user deletes F at P (held on the server unless `held`
 * is false), moves G onto P (refused), and saves G there. A binds F and G at P, and P holds the
 * saved bytes.
 */
function refusedOverMissing(w: World, shape: Shape = {}): void {
  const {
    held = true,
    missingItem = true,
    save = "after-refusal",
    saveOn = A,
    blockedAt = P,
    local = C3,
  } = shape;
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
  for (const device of [A, B]) {
    w.ledger.recordSeedFile({ device, path: Q, contentHash: C2 });
    w.ledger.recordDelivery({ device, file: G, revision: "RG" as never, path: Q });
  }
  w.dev(B).files.push({ path: Q, contentHash: C2 });
  w.dev(B).bindings.push({ file: G, path: Q, baseHash: C2 });

  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  if (held) w.decide(A, "OD", "delete", "delete-held", { holdId: H, hash: C1 });

  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: G,
    path: P,
    base: "RG" as never,
    contentHash: null,
  });
  if (save === "before-refusal") userSave(w, saveOn);
  w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
  if (save === "after-refusal") userSave(w, saveOn);

  const a = w.dev(A);
  a.files = [{ path: P, contentHash: local }];
  a.bindings = [
    { file: F, path: P, baseHash: C1 },
    { file: G, path: P, baseHash: C2 },
  ];
  if (missingItem) a.items.push({ kind: "missing", path: P, file: F, contentHash: null });
  if (blockedAt !== null) {
    a.items.push({
      kind: "blocked",
      path: blockedAt,
      file: G,
      contentHash: null,
      targetPath: null,
    });
  }
}

function contentOfF(w: World): string[] {
  return checkInv1(w.state, w.ledger)
    .filter((f) => f.clause === "device:content" && f.message.includes(`file ${F} `))
    .map((f) => f.message);
}

function onA(w: World): string[] {
  return checkInv1(w.state, w.ledger)
    .filter((f) => f.message.startsWith("device A"))
    .map((f) => f.message);
}

describe("INV-1: a missing file's path holds a refused file's held-back save (seed 50)", () => {
  test("accepted: the missing item explains the content difference", () => {
    const w = new World();
    refusedOverMissing(w);
    assert.deepEqual(onA(w), []);
  });
});

describe("INV-1: a missing file under a refused file, still reported", () => {
  test("no missing item", () => {
    const w = new World();
    refusedOverMissing(w, { missingItem: false });
    assert.equal(contentOfF(w).length, 1);
  });

  test("a missing item with no accepted cause", () => {
    const w = new World();
    refusedOverMissing(w, { held: false });
    assert.equal(contentOfF(w).length, 1);
  });

  test("a hold since resolved", () => {
    const w = new World();
    refusedOverMissing(w);
    w.ledger.recordOwnerAction({ action: "accept-hold", target: H });
    w.ledger.recordHoldResolved(H);
    assert.equal(contentOfF(w).length, 1);
  });

  test("bytes no user saved there", () => {
    const w = new World();
    refusedOverMissing(w, { save: "none" });
    assert.equal(contentOfF(w).length, 1);
  });

  test("bytes other than the ones the user saved there", () => {
    const w = new World();
    refusedOverMissing(w, { local: C1 });
    assert.equal(contentOfF(w).length, 0, "the file's own content is no difference");
    const again = new World();
    refusedOverMissing(again, { local: "sha256:other" as ContentHash });
    assert.equal(contentOfF(again).length, 1);
  });

  test("the same bytes saved on another device", () => {
    const w = new World();
    refusedOverMissing(w, { saveOn: B });
    assert.equal(contentOfF(w).length, 1);
  });

  test("a save made before the refusal, with no move recorded by the device", () => {
    const w = new World();
    refusedOverMissing(w, { save: "before-refusal" });
    assert.equal(contentOfF(w).length, 1);
  });

  test("no blocked item for the refused file", () => {
    const w = new World();
    refusedOverMissing(w, { blockedAt: null });
    assert.equal(contentOfF(w).length, 1);
  });

  test("a blocked item for the refused file at another path", () => {
    const w = new World();
    refusedOverMissing(w, { blockedAt: Q });
    assert.equal(contentOfF(w).length, 1);
  });

  test("a refusal the user's later move of the refused file ended", () => {
    const w = new World();
    refusedOverMissing(w);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OM2"),
      kind: "move",
      file: G,
      path: Q,
      base: "RG" as never,
      contentHash: null,
    });
    w.decide(A, "OM2", "move", "committed", { file: G, path: Q });
    assert.equal(contentOfF(w).length, 1);
  });
});
