/**
 * Decisions AL and AS together (seeds 3056, 5760, 5783): the user moves the local file a new server
 * file G is started from on, and then deletes it there, after the device took it up and before the
 * server commits it. The device queues the move and the delete for G. Both are what the user did to
 * that local file, so they trace to the user (G4, the INV-3 trace, INV-11), also through a
 * `device-clone` that inherited the queue (decision AP).
 *
 * Still reported: where the device queued no such move, or one to another path, or before the
 * user's; when another file stood where the user deleted; when the user moved on before the offer
 * was sent; when a crash discarded the events; and a second delete for one ask.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, B, C1, C2, C3, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");
const ON = path("daily/b.md");
const OTHER = path("daily/c.md");
const RG = rev("RG");

interface Shape {
  readonly moved?: "after-offer" | "before-offer";
  /** What stood where the user deleted: the moved file, or another the user had put there. */
  readonly deleted?: "moved" | "another";
  /** Where the queued move the device recorded for G goes; null for none. */
  readonly queued?: VaultPath | null;
  readonly queuedBy?: "A" | "B";
  readonly queuedBeforeMove?: boolean;
  readonly crashed?: boolean;
}

function save(w: World, at: VaultPath, hash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
}

function sendOffer(w: World): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
    fromQueuedOperation: true,
  });
}

function queueMove(w: World, shape: Shape): void {
  const { queued = ON, queuedBy = "A" } = shape;
  if (queued === null) return;
  w.ledger.recordPathOperationQueued({
    device: queuedBy === "A" ? A : B,
    files: [G],
    queued: [],
    kind: "move",
    toPaths: [queued],
  });
}

/** A's offer of the user's file at P, which the user moves on to ON and deletes there; G commits. */
function world(shape: Shape = {}): World {
  const { moved = "after-offer", deleted = "moved" } = shape;
  const w = new World();
  save(w, P, C2, C1);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C2,
    target: { file: F },
  });
  w.commit({ op: "O-web", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
  if (shape.queuedBeforeMove === true) queueMove(w, shape);
  if (moved === "after-offer") sendOffer(w);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: ON, leavesSyncedSet: false });
  if (moved === "before-offer") sendOffer(w);
  if (deleted === "another") {
    w.ledger.recordUserMove({ device: A, fromPath: ON, toPath: OTHER, leavesSyncedSet: false });
    save(w, ON, C3, null);
  }
  w.ledger.recordUserDelete({ device: A, path: ON, localHash: deleted === "another" ? C3 : C2 });
  if (shape.crashed === true) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  w.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G, path: P });
  w.acknowledge(A, "OF", "committed", RG, C2);
  if (shape.queuedBeforeMove !== true) queueMove(w, shape);
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "delete" });
  return w;
}

function sendMove(w: World): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: G,
    path: ON,
    base: RG,
    contentHash: null,
  });
}

function sendDelete(w: World, id = "OD", revision = "RG2", device = A): void {
  w.ledger.recordOperationSent({
    device,
    operationId: op(id),
    kind: "delete",
    file: G,
    path: P,
    base: RG,
    contentHash: null,
  });
  w.commit({ op: id, rev: revision, kind: "delete", hash: C2, file: G, path: P, state: "deleted" });
  w.decide(device, id, "delete", "committed", {
    base: RG,
    file: G,
    path: P,
    revisions: [rev(revision)],
  });
}

function findings(w: World): string[] {
  return [
    ...w.ledger.identity.findings.map((f) => f.clause),
    ...checkInv3(w.state, w.ledger)
      .filter((f) => f.clause === "untraced-delete")
      .map((f) => f.clause),
    ...checkInv11(w.state, w.ledger)
      .filter((f) => f.message.includes("OD"))
      .map((f) => f.clause),
  ];
}

const NO_DELETE = ["G4:unrequested-delete", "untraced-delete", "unknown-derivation"];

describe("decisions AL and AS: the offered file moved on and then deleted", () => {
  test("the device queued the move for the new file: the move and the delete are the user's", () => {
    const w = world();
    sendMove(w);
    sendDelete(w);
    assert.deepEqual(findings(w), []);
    assert.notEqual(w.ledger.identity.linkOf(G), w.ledger.identity.linkOf(F));
  });

  test("a clone that inherited the queue sends the delete (decision AP)", () => {
    const w = world();
    w.ledger.recordClonedStore("D", []);
    w.ledger.recordClonedQueue(A, "D", [
      { operationId: op("OD"), kind: "delete", target: { kind: "file", file: G } },
    ]);
    sendDelete(w, "OD", "RG2", "D");
    assert.deepEqual(findings(w), []);
  });

  for (const [name, shape] of [
    ["the device queued no move of the new file", { queued: null }],
    ["the device queued a move of it to another path", { queued: OTHER }],
    ["another device queued the move", { queuedBy: "B" }],
    ["the device queued a move there before the user's", { queuedBeforeMove: true }],
    ["the user deleted another file where the moved one had stood", { deleted: "another" }],
    ["the user moved it before the offer was sent", { moved: "before-offer" }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      const w = world(shape);
      sendDelete(w);
      assert.deepEqual(findings(w).slice(-3), NO_DELETE);
    });
  }

  test("still reported: a crash discarded the events before the offer committed", () => {
    const w = world({ crashed: true });
    sendDelete(w);
    assert.ok(findings(w).includes("G4:unrequested-delete"));
  });

  test("still reported: a second delete for one ask", () => {
    const w = world();
    sendDelete(w);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OD2"),
      kind: "delete",
      file: G,
      path: P,
      base: rev("RG2"),
      contentHash: null,
    });
    assert.deepEqual(findings(w), ["G4:unrequested-delete"]);
  });
});
