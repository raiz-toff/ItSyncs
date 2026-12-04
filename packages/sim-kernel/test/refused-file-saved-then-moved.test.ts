/**
 * Seed 289 (INV-1 `device:content`): a refused file's differing local bytes may be a version the
 * user saved on that device after the refusal at another path, when the user's own moves of that
 * saved file then took it to the binding's path. The harness records the user's saves and moves,
 * so the bytes come from the user's work, and the blocked item is the device's report of the
 * refusal (FR-044). Bytes no user saved, a save of another logical file, a move the device made
 * itself, a move the device never took in, and a chain that does not end at the local path stay
 * reported.
 */
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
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
  op,
  P,
  path,
  R1,
  World,
} from "./invariant-fixtures.js";

const Q = path("notes/moved.md");
const S = path("notes/saved.md");
const M = path("notes/middle.md");
const S2 = path("notes/other.md");

function refusedMove(w: World): void {
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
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
}

/** A keeps F at Q holding `local`, blocked at Q (FR-044). */
function blockedAtQ(w: World, local: ContentHash): void {
  w.dev(A).files = w.dev(A).files.filter((f) => f.path !== P);
  w.dev(A).files.push({ path: Q, contentHash: local });
  w.dev(A).bindings = [{ file: F, path: Q, baseHash: C1 }];
  w.dev(A).items.push({ kind: "blocked", path: Q, file: F, contentHash: null, targetPath: null });
}

function saveAt(w: World, at: typeof S, hash: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function userMove(w: World, from: typeof S, to: typeof S): void {
  w.ledger.recordUserMove({ device: A, fromPath: from, toPath: to, leavesSyncedSet: false });
}

const onA = (w: World) =>
  checkInv1(w.state, w.ledger).filter((f) => f.message.startsWith("device A"));
const REASON = /only a path difference/;

describe("INV-1: a refused file's bytes saved at another path, then moved by the user", () => {
  test("seed 289 shape: saved at S after the refusal, moved by the user to the local path", () => {
    const w = new World();
    refusedMove(w);
    saveAt(w, S, C2);
    userMove(w, S, Q);
    blockedAtQ(w, C2);
    assertClean(onA(w));
  });

  test("two user moves in a row lead from the saved path to the local path", () => {
    const w = new World();
    refusedMove(w);
    saveAt(w, S, C2);
    userMove(w, S, M);
    userMove(w, M, Q);
    blockedAtQ(w, C2);
    assertClean(onA(w));
  });
});

describe("INV-1: still reported when the saved bytes did not travel by the user's moves", () => {
  test("bytes no user saved, though the user moved another file to the local path", () => {
    const w = new World();
    refusedMove(w);
    saveAt(w, S, C3);
    userMove(w, S, Q);
    blockedAtQ(w, C2);
    assertFinding(onA(w), "INV-1", "device:content", REASON);
  });

  test("the saved bytes are another logical file's, which the user did not move to the path", () => {
    const w = new World();
    refusedMove(w);
    saveAt(w, S, C2);
    saveAt(w, S2, C3);
    userMove(w, S2, Q);
    blockedAtQ(w, C2);
    assertFinding(onA(w), "INV-1", "device:content", REASON);
  });

  test("the file was moved by the device, not the user", () => {
    const w = new World();
    refusedMove(w);
    saveAt(w, S, C2);
    w.ledger.recordLocalMove({ device: A, fromPath: S, toPath: Q, contentHash: C2 });
    blockedAtQ(w, C2);
    assertFinding(onA(w), "INV-1", "device:content", REASON);
  });

  test("the user's move did not start at the path the file was saved at", () => {
    const w = new World();
    refusedMove(w);
    saveAt(w, S, C2);
    saveAt(w, S2, C4);
    userMove(w, M, Q);
    blockedAtQ(w, C2);
    assertFinding(onA(w), "INV-1", "device:content", REASON);
  });

  test("the chain of moves ends at another path than the local file's", () => {
    const w = new World();
    refusedMove(w);
    saveAt(w, S, C2);
    userMove(w, S, M);
    blockedAtQ(w, C2);
    assertFinding(onA(w), "INV-1", "device:content", REASON);
  });

  test("the move was one the device never took in", () => {
    const w = new World();
    refusedMove(w);
    saveAt(w, S, C2);
    w.ledger.recordDeviceCrash({ device: A });
    userMove(w, S, Q);
    w.ledger.judgeUnobserved(A);
    blockedAtQ(w, C2);
    assertFinding(onA(w), "INV-1", "device:content", REASON);
  });

  test("the save was made before the refusal", () => {
    const w = new World();
    saveAt(w, S, C2);
    userMove(w, S, Q);
    refusedMove(w);
    blockedAtQ(w, C2);
    assertFinding(onA(w), "INV-1", "device:content", REASON);
  });
});
