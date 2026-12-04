/**
 * INV-1 `device:content`, decision BA (reworded 2026-11-28; seed 950): the user moved F and the
 * device recorded (queued) the move; the user then saved F, while the move was still in flight;
 * the server then refused the move. The save is held back like any later save of a refused file
 * (FR-044), so the local bytes may differ from the server's.
 *
 * Still reported: a save made before the move was recorded, a save of another logical file, local
 * bytes no user saved, a save at another path, and a save after the refusal of other bytes.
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
  F,
  op,
  P,
  path,
  R1,
  World,
} from "./invariant-fixtures.js";

const Q = path("notes/moved.md");
const OTHER = path("notes/other.md");

function userMove(w: World): void {
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
}

function recordMove(w: World): void {
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
}

function sendAndRefuse(w: World): void {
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

function save(w: World, at: typeof P, hash: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
}

/** A keeps F at Q holding `local`, blocked at Q (FR-044). */
function blockedAtQ(w: World, local: ContentHash): void {
  w.dev(A).files = w.dev(A).files.filter((f) => f.path !== P);
  w.dev(A).files.push({ path: Q, contentHash: local });
  w.dev(A).bindings = [{ file: F, path: Q, baseHash: C1 }];
  w.dev(A).items.push({ kind: "blocked", path: Q, file: F, contentHash: null, targetPath: null });
}

const onA = (w: World) =>
  checkInv1(w.state, w.ledger).filter((f) => f.message.startsWith("device A"));
const REASON = /only a path difference/;

describe("INV-1: a save made while the refused move was recorded and in flight", () => {
  test("accepted: saved at Q after the move was recorded, before it was sent and refused", () => {
    const w = new World();
    userMove(w);
    recordMove(w);
    save(w, Q, C2);
    sendAndRefuse(w);
    blockedAtQ(w, C2);
    assertClean(onA(w));
  });
});

describe("INV-1: still reported", () => {
  test("the save was made before the move was recorded", () => {
    const w = new World();
    userMove(w);
    save(w, Q, C2);
    recordMove(w);
    sendAndRefuse(w);
    blockedAtQ(w, C2);
    assertFinding(onA(w), "INV-1", "device:content", REASON);
  });

  test("the local bytes are not the saved ones", () => {
    const w = new World();
    userMove(w);
    recordMove(w);
    save(w, Q, C2);
    sendAndRefuse(w);
    blockedAtQ(w, C3);
    assertFinding(onA(w), "INV-1", "device:content", REASON);
  });

  test("the save is of another logical file at another path", () => {
    const w = new World();
    userMove(w);
    recordMove(w);
    save(w, OTHER, C2);
    sendAndRefuse(w);
    blockedAtQ(w, C2);
    assertFinding(onA(w), "INV-1", "device:content", REASON);
  });

  test("the move was never recorded by the device", () => {
    const w = new World();
    userMove(w);
    save(w, Q, C2);
    sendAndRefuse(w);
    blockedAtQ(w, C2);
    assertFinding(onA(w), "INV-1", "device:content", REASON);
  });
});
