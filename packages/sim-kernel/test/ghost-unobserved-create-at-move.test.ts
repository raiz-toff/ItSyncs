/**
 * Owner decision F, a user move the device did take in (seed 249, mixed-version, 11 actions). The
 * user saved a new file at Q and moved it to P2 before the device had recorded anything of it; the
 * device's waiting events were recorded against the vault as it was (`deferPastRename`), so it
 * queued one create of the file at P2 and no move. That create is the device taking in the move:
 * at the next crash the move is not judged "never taken in", the file stays the one the user saved,
 * and a later save at P2 sent as an edit of the created server file is no conflicting link.
 *
 * A move of a file the device had already recorded (a queued create, or a server file) is still
 * taken in only by a move or delete queue item, as before.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import type { UserMove } from "#src/ghost/ledger.js";
import { A, C2, C3, C4, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/c.md");
const P2 = path("inbox.md");
const G = file("G");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function record(w: World, id: string, at: VaultPath, hash: ContentHash, target: object): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({ device: A, operationId: op(id), contentHash: hash, target });
}

/** A sends the create it recorded at P2, committed as server file G and acknowledged. */
function createCommits(w: World, id: string, hash: ContentHash): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "create",
    file: null,
    path: P2,
    base: null,
    contentHash: hash,
  });
  w.commit({ op: id, rev: "RG", kind: "create", hash, file: G, path: P2 });
  w.decide(A, id, "create", "committed", { file: G, path: P2, hash, revisions: [rev("RG")] });
  w.acknowledge(A, id, "committed", rev("RG"), hash);
}

function userSave(w: World, at: VaultPath, hash: ContentHash, from: ContentHash | null) {
  return w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

function userMove(w: World, from: VaultPath, to: VaultPath): UserMove {
  return w.ledger.recordUserMove({
    device: A,
    fromPath: from,
    toPath: to,
    leavesSyncedSet: false,
    localHash: null,
  });
}

describe("decision F: a create at the move's target takes in a move of a file not yet recorded", () => {
  test("seed 249 shape: saved at Q, moved to P2, created at P2; a later save there edits G", () => {
    const w = new World();
    const saved = userSave(w, Q, C2, null);
    const move = userMove(w, Q, P2);
    record(w, "OC", P2, C2, { path: P2 });
    createCommits(w, "OC", C2);
    crash(w);
    assert.equal(w.ledger.isUnobserved(move), false, "the device took the move in");
    const later = userSave(w, P2, C3, C2);
    assert.equal(
      w.ledger.identity.canonical(later.logical),
      w.ledger.identity.canonical(saved.logical),
    );
    record(w, "OE", P2, C3, { file: G });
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
      w.ledger.identity.findings.map((f) => f.clause),
      [],
    );
  });

  test("near miss: a file the device had already recorded at Q needs a move queue item", () => {
    const w = new World();
    userSave(w, Q, C2, null);
    record(w, "OQ", Q, C2, { path: Q });
    const move = userMove(w, Q, P2);
    record(w, "OC", P2, C2, { path: P2 });
    crash(w);
    assert.equal(w.ledger.isUnobserved(move), true);
  });

  test("near miss: a synced file moved and recorded as a create at the target is not taken in", () => {
    const w = new World();
    const move = userMove(w, P, P2);
    record(w, "OC", P2, C4, { path: P2 });
    crash(w);
    assert.equal(w.ledger.isUnobserved(move), true);
    assert.notEqual(w.ledger.identity.linkOf(F), null);
  });

  test("near miss: a create recorded at another path does not take the move in", () => {
    const w = new World();
    userSave(w, Q, C2, null);
    const move = userMove(w, Q, P2);
    record(w, "OC", path("notes/other.md"), C2, { path: path("notes/other.md") });
    crash(w);
    assert.equal(w.ledger.isUnobserved(move), true);
  });
});
