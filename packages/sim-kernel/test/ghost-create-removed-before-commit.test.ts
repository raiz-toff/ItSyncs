/**
 * G5 for FR-074 when the user removes the kept file between the create's send and its commit (seed
 * 708, high-sequence, full length). F is deleted on the server while device A keeps the file, and
 * the user changes it, so A sends a create of the changed content where the user keeps the file.
 * The create waits a long time for its answer. Before the server commits it the user saves the
 * file again and deletes it. A file the user deleted after the send is judged where the user kept
 * it when the device sent the create: the delete does not make the create another file's.
 *
 * Still reported: the same create while F is live (seed 431), a create of the deleted file's
 * unchanged content (review P7-m4), a create at a path where the user did not keep the file when
 * it was sent, a file the user moved away after the send, and a file that left the path with no
 * user delete.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/c.md");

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

function sendCreate(w: World, at: VaultPath, hash: ContentHash): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
  });
}

function commitNew(w: World, at: VaultPath, hash: ContentHash): void {
  w.commit({ op: "OC", rev: "RG", kind: "create", hash, file: G, path: at });
}

function explained(w: World): boolean {
  return w.ledger.identity.explanationOf(rev("RG")) !== null;
}

function inFamily(w: World): boolean {
  const logical = w.ledger.identity.linkOf(F);
  assert.ok(logical !== null);
  return w.ledger.identity.familyOf(logical).has(G);
}

/** F is deleted on the server unless `keepF`; the user changes the kept file and A sends its create. */
function keptChangedAndSent(keepF = false): World {
  const w = new World();
  if (!keepF) w.delete(B, "OD", "R2", R1);
  save(w, P, C2, C1);
  sendCreate(w, P, C2);
  return w;
}

describe("FR-074: a create of a kept file the user removed before the commit", () => {
  test("the file still at the path: the create starts a new file there (SP-135)", () => {
    const w = keptChangedAndSent();
    commitNew(w, P, C2);
    assert.ok(explained(w));
    assert.ok(inFamily(w));
  });

  test("seed 708 shape: the user deleted the file after the send and before the commit", () => {
    const w = keptChangedAndSent();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    commitNew(w, P, C2);
    assert.ok(explained(w));
    assert.ok(inFamily(w));
    assert.deepEqual(
      w.ledger.identity.findings.map((finding) => finding.clause),
      [],
    );
  });

  test("the same when the user saved again and then deleted the file", () => {
    const w = keptChangedAndSent();
    save(w, P, C3, C2);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    commitNew(w, P, C2);
    assert.ok(explained(w));
    assert.ok(inFamily(w));
  });

  test("still reported: the user moved the file away after the send", () => {
    const w = keptChangedAndSent();
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    commitNew(w, P, C2);
    assert.equal(explained(w), false);
  });

  test("still reported: the user moved the file away after the send and deleted it there", () => {
    const w = keptChangedAndSent();
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    commitNew(w, P, C2);
    assert.equal(explained(w), false);
  });

  test("still reported: the file left the path after the send with no user delete", () => {
    const w = keptChangedAndSent();
    w.ledger.recordLocalRemoval(A, P);
    commitNew(w, P, C2);
    assert.equal(explained(w), false);
  });

  test("still reported: seed 431 shape, the file's server file is still live", () => {
    const w = keptChangedAndSent(true);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    commitNew(w, P, C2);
    assert.equal(explained(w), false);
  });

  test("still reported: the deleted file's unchanged content (P7-m4)", () => {
    const w = new World();
    w.delete(B, "OD", "R2", R1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C1 });
    sendCreate(w, P, C1);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    commitNew(w, P, C1);
    assert.equal(explained(w), false);
  });

  test("still reported: a create at a path where the user did not keep the file when it was sent", () => {
    const w = new World();
    w.delete(B, "OD", "R2", R1);
    save(w, P, C2, C1);
    sendCreate(w, Q, C2);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    commitNew(w, Q, C2);
    assert.equal(explained(w), false);
  });

  test("still reported: the user had deleted the file before the create was sent", () => {
    const w = new World();
    w.delete(B, "OD", "R2", R1);
    save(w, P, C2, C1);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    sendCreate(w, P, C2);
    commitNew(w, P, C2);
    assert.equal(explained(w), false);
  });
});

/**
 * What the user saved in that local file after the send and before deleting it was queued behind
 * the create, so the device sends it as the new file's edit, and the delete as the new file's
 * delete (decision AS).
 */
describe("FR-074: a save queued behind the create of a file the user then deleted", () => {
  /** The user saves `hash` at `at`, A reads it and sends it as an edit of G after G's commit. */
  function editOfNewFile(w: World, hash: ContentHash): string[] {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: G,
      path: null,
      base: rev("RG"),
      contentHash: hash,
    });
    return w.ledger.identity.findings.map((finding) => finding.clause);
  }

  test("seed 708 shape: the save made between the send and the delete is the new file's edit", () => {
    const w = keptChangedAndSent();
    save(w, P, C3, C2);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    commitNew(w, P, C2);
    assert.deepEqual(editOfNewFile(w, C3), []);
  });

  test("still reported: an edit of the new file carrying the version the file had before the create", () => {
    const w = new World();
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C1 });
    w.delete(B, "OD", "R2", R1);
    save(w, P, C2, C1);
    sendCreate(w, P, C2);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    commitNew(w, P, C2);
    assert.deepEqual(editOfNewFile(w, C1), ["G3:conflicting-link"]);
  });

  test("still reported: an edit of the new file carrying another file's bytes", () => {
    const w = keptChangedAndSent();
    save(w, Q, C3, null);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    commitNew(w, P, C2);
    assert.deepEqual(editOfNewFile(w, C3), ["G3:conflicting-link"]);
  });

  test("still reported: the same save when the user deleted the file before the create was sent", () => {
    const w = new World();
    w.delete(B, "OD", "R2", R1);
    save(w, P, C2, C1);
    save(w, P, C3, C2);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    sendCreate(w, P, C2);
    commitNew(w, P, C2);
    assert.ok(editOfNewFile(w, C3).length > 0);
  });
});

interface Moved {
  /** Where the device queues the move of the queued create to, or null for nothing queued. */
  readonly queuedTo?: VaultPath | null;
  readonly live?: boolean;
  readonly beforeSend?: boolean;
  /** The user moved it on again, and the device queued nothing for that. */
  readonly again?: boolean;
}

/** User-choices seed 0, device A: the user moves the kept file after the send, and A queues that move. */
function movedOnAndQueued(shape: Moved = {}): World {
  const { queuedTo = Q, live = false } = shape;
  const w = new World();
  if (!live) w.delete(B, "OD", "R2", R1);
  save(w, P, C2, C1);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: P },
  });
  const move = (fromPath: VaultPath, toPath: VaultPath): void => {
    w.ledger.recordUserMove({ device: A, fromPath, toPath, leavesSyncedSet: false });
  };
  if (shape.beforeSend !== true) sendCreate(w, P, C2);
  move(P, Q);
  if (queuedTo !== null) {
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OC")],
      kind: "move",
      toPaths: [queuedTo],
    });
  }
  if (shape.beforeSend === true) sendCreate(w, P, C2);
  if (shape.again === true) move(Q, path("todo.md"));
  save(w, Q, C3, C2);
  commitNew(w, P, C2);
  return w;
}

describe("FR-074: a create of a kept file the user moved on after the send", () => {
  test("user-choices seed 0: the device queued that move behind the create", () => {
    const w = movedOnAndQueued();
    assert.ok(explained(w));
    w.acknowledge(A, "OC", "committed", rev("RG"), C2);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OM"),
      kind: "move",
      file: G,
      path: Q,
      base: rev("RG"),
      contentHash: null,
    });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: G,
      path: null,
      base: rev("RG"),
      contentHash: C3,
    });
    assert.deepEqual(
      w.ledger.identity.findings.map((finding) => finding.clause),
      [],
    );
  });

  for (const [name, shape] of [
    ["the device queued no move", { queuedTo: null }],
    ["it queued a move to another path", { queuedTo: path("daily/z.md") }],
    ["the server file is live", { live: true }],
    ["the user moved it on again and the device queued nothing for that", { again: true }],
  ] as [string, Moved][]) {
    test(`still reported: ${name}`, () => {
      assert.equal(explained(movedOnAndQueued(shape)), false);
    });
  }
});
