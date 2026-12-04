/**
 * A refused move's file whose fetch was held back first by its own queued move and then by the
 * standing refusal (owner decision B2; seed 0, mixed, device A). Another device's edit of the file
 * commits after the device recorded its move but before the server refused it. The device keeps
 * its local bytes, the file's own base, because its queued move comes first, and after the refusal
 * the blocked item stops the fetch. The server's revision is older than the refusal but newer than
 * the move's queue item, and the device never held it: the content difference is the refusal's
 * doing, as one committed after the refusal is.
 *
 * Still reported: a revision committed before the device recorded the move (it could have had it),
 * a revision the device held, a refusal that has ended, local bytes that are neither the file's
 * base nor a user save, and a move the device never recorded.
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

function userMove(w: World): void {
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
}

function recordMove(w: World): void {
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
}

function sendMove(w: World): void {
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

function editElsewhere(w: World): void {
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C3 });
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

describe("INV-1: a fetch held back by the queued move, then by the refusal (seed 0)", () => {
  test("accepted: the edit committed after the move was recorded and before the refusal", () => {
    const w = new World();
    userMove(w);
    recordMove(w);
    editElsewhere(w);
    sendMove(w);
    refuse(w);
    blockedAtQ(w, C1);
    assertClean(onA(w));
  });
});

describe("INV-1: still reported", () => {
  test("the edit committed before the device recorded the move", () => {
    const w = new World();
    userMove(w);
    editElsewhere(w);
    recordMove(w);
    sendMove(w);
    refuse(w);
    blockedAtQ(w, C1);
    assertFinding(onA(w), "INV-1", "device:content", /only a path difference/);
  });

  test("the device held that revision", () => {
    const w = new World();
    userMove(w);
    recordMove(w);
    editElsewhere(w);
    w.ledger.recordDelivery({ device: A, file: F, revision: "RE" as never, path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
    sendMove(w);
    refuse(w);
    blockedAtQ(w, C1);
    assertFinding(onA(w), "INV-1", "device:content", /only a path difference/);
  });

  test("the refusal has ended", () => {
    const w = new World();
    userMove(w);
    recordMove(w);
    editElsewhere(w);
    sendMove(w);
    refuse(w);
    for (const cause of w.ledger.log.causes) w.ledger.endCause(cause);
    blockedAtQ(w, C1);
    assertFinding(onA(w), "INV-1", "device:content", /ended|content/);
  });

  test("local bytes that are neither the file's base nor a user save", () => {
    const w = new World();
    userMove(w);
    recordMove(w);
    editElsewhere(w);
    sendMove(w);
    refuse(w);
    blockedAtQ(w, C2);
    assertFinding(onA(w), "INV-1", "device:content", /only a path difference/);
  });

  test("a move the device never recorded", () => {
    const w = new World();
    userMove(w);
    editElsewhere(w);
    sendMove(w);
    refuse(w);
    blockedAtQ(w, C1);
    assertFinding(onA(w), "INV-1", "device:content", /only a path difference/);
  });
});
