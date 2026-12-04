/**
 * A refused move's file diverging in content (2026-11-22, seeds 130, 238, 258, 280, 542, 755, 910,
 * 940). Device A moved F from P to Q and the server answered `path-collision`, so the move is
 * blocked with an item at Q (FR-044). Under owner decision B2 only an acknowledged delete, move or
 * folder move ends the refusal, so the device records no edit of F (the item stands for the path)
 * and applies no other device's change either (`canFetch`). INV-1 accepts a content difference on
 * that very file only in the tight form: the local bytes are a version the user saved there after
 * the refusal, or the server's revision of F is newer than the refusal.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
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

const Q = path("notes/moved.md");
const G = file("G");

function sendMove(w: World): void {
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
}

function refuse(w: World): void {
  w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
}

/** A keeps F at Q holding `local`, blocked at Q (FR-044). */
function blockedAtQ(w: World, local: ContentHash): void {
  w.dev(A).files = w.dev(A).files.filter((f) => f.path !== P);
  w.dev(A).files.push({ path: Q, contentHash: local });
  w.dev(A).bindings = [{ file: F, path: Q, baseHash: C1 }];
  w.dev(A).items.push({ kind: "blocked", path: Q, file: F, contentHash: null, targetPath: null });
}

function userSave(w: World, hash: ContentHash, device: DeviceId = A): void {
  w.ledger.recordUserSave({
    device,
    path: Q,
    contentHash: hash,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
}

/** Another device's edit of F commits on the server. */
function editElsewhere(w: World, hash = C3): void {
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash });
}

const onA = (w: World) =>
  checkInv1(w.state, w.ledger).filter((f) => f.message.startsWith("device A"));

describe("INV-1: a refused move's file whose content diverged for the refusal", () => {
  test("seed 910 shape: the user saves the blocked file after the refusal", () => {
    const w = new World();
    sendMove(w);
    refuse(w);
    userSave(w, C2);
    blockedAtQ(w, C2);
    assertClean(onA(w));
  });

  test("another device's edit committed after the refusal, which the device may not fetch", () => {
    const w = new World();
    sendMove(w);
    refuse(w);
    editElsewhere(w);
    blockedAtQ(w, C1);
    assertClean(onA(w));
  });

  test("before the content cause, a refused move explains the path difference alone", () => {
    const w = new World();
    sendMove(w);
    refuse(w);
    blockedAtQ(w, C1);
    assertClean(onA(w));
  });
});

describe("INV-1: still reported", () => {
  test("local bytes no user saved there", () => {
    const w = new World();
    sendMove(w);
    refuse(w);
    blockedAtQ(w, C2);
    assertFinding(onA(w), "INV-1", "device:content", /only a path difference/);
  });

  test("a user save made before the refusal", () => {
    const w = new World();
    sendMove(w);
    userSave(w, C2);
    refuse(w);
    blockedAtQ(w, C2);
    assertFinding(onA(w), "INV-1", "device:content", /only a path difference/);
  });

  test("the same bytes saved on another device", () => {
    const w = new World();
    sendMove(w);
    refuse(w);
    userSave(w, C2, B);
    blockedAtQ(w, C2);
    assertFinding(onA(w), "INV-1", "device:content", /only a path difference/);
  });

  test("a server edit committed before the refusal, which the device never applied", () => {
    const w = new World();
    sendMove(w);
    editElsewhere(w);
    refuse(w);
    blockedAtQ(w, C1);
    assertFinding(onA(w), "INV-1", "device:content", /only a path difference/);
  });

  test("a refusal naming another file explains nothing about this one", () => {
    const w = new World();
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C3, file: G, path: path("x.md") });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OM"),
      kind: "move",
      file: G,
      path: Q,
      base: null,
      contentHash: null,
    });
    refuse(w);
    userSave(w, C2);
    blockedAtQ(w, C2);
    w.dev(A).files.push({ path: path("x.md"), contentHash: C3 });
    w.dev(A).bindings.push({ file: G, path: path("x.md"), baseHash: C3 });
    const findings = onA(w).filter((f) => f.message.includes(`file ${F}`));
    assert.ok(findings.length > 0, JSON.stringify(onA(w)));
  });
});

describe("INV-1: a file the user moved unseen onto the refused path (decision F2; user-choices seed 778)", () => {
  const X = path("inbox.md");

  interface Shape {
    /** The refused file left the refused path unseen before. */
    readonly left?: boolean;
    readonly moved?: boolean;
    /** The device took the user's later move in. */
    readonly taken?: boolean;
    readonly local?: ContentHash;
    readonly refuseLast?: boolean;
  }

  function movedOnto(shape: Shape = {}) {
    const { left = true, moved = true, taken = false, local = C2, refuseLast = false } = shape;
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    sendMove(w);
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
    w.ledger.judgeUnobserved(A);
    if (!refuseLast) refuse(w);
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    if (left) w.ledger.recordUserDelete({ device: A, path: Q, localHash: C1 });
    if (taken) w.ledger.recordDeviceRestart(A);
    if (moved) {
      w.ledger.recordUserMove({ device: A, fromPath: X, toPath: Q, leavesSyncedSet: false });
    }
    if (taken)
      w.ledger.recordPathOperationQueued({ device: A, files: [], queued: [], kind: "move" });
    else w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
    if (refuseLast) refuse(w);
    blockedAtQ(w, local);
    return onA(w).filter((f) => f.clause === "device:content");
  }

  test("the bytes are held back like a save of the refused file", () => {
    assertClean(movedOnto());
  });

  for (const [name, shape] of [
    ["the refused file still stood there", { left: false }],
    ["the user moved nothing there", { moved: false }],
    ["other bytes than the moved file's", { local: C3 }],
    ["the refusal came after the move", { refuseLast: true }],
  ] as [string, Shape][]) {
    test(`near miss: ${name}`, () => {
      assert.ok(movedOnto(shape).length > 0);
    });
  }
});
