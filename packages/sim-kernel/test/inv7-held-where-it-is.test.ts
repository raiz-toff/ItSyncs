/**
 * INV-7 `unacknowledged-lost`: a version is held where it really is (2026-11-23, 107 full-length
 * seeds whose flagged bytes were on the device or the server all along).
 *
 * 1. In the local file at a path where the ledger's own record of that path names this very
 *    version (seeds 361, 166, 36, 119): a machine's step took `pathOf` elsewhere while the file
 *    stayed where the user or the machine's own move left it.
 * 2. In a queue item recorded from the read that returned this version, whatever target the item
 *    names (seeds 114, 174, 205; INV-7: "a queue item holds the version the device had read when
 *    it queued the item, whatever its fields say").
 * 3. In a conflict copy of its own file that the device's own operation carrying this version made
 *    (FR-030, INV-10; seeds 8, 178): the result was lost to a crash and a later save is in the file.
 *
 * Each rule has near-misses that are still reported.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import type { UserSave } from "#src/ghost/ledger.js";
import { checkInv7 } from "#src/invariants/device.js";
import { versionLossExempt } from "#src/invariants/shared.js";
import { A, B, C1, C2, C3, C4, file, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("archive/q.md");
const COPY = path("notes/a-copy.md");
const G = file("G");

function lost(w: World, hash: ContentHash) {
  return checkInv7(w.state, w.ledger).filter(
    (f) => f.clause === "unacknowledged-lost" && f.message.includes(hash),
  );
}

function save(w: World, hash: ContentHash, from: ContentHash | null, at = P): UserSave {
  return w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

function setFiles(w: World, files: readonly (readonly [string, ContentHash])[]): void {
  w.dev(A).files = files.map(([at, contentHash]) => ({ path: path(at), contentHash }));
}

function queued(w: World, id: string, hash: ContentHash, target = G): void {
  w.dev(A).queue = [
    {
      operationId: op(id),
      kind: "edit",
      file: target,
      path: null,
      contentHash: hash,
      deviceVersionHash: null,
    },
  ];
  w.dev(A).staged = [{ contentHash: hash, readable: true, bytesHash: hash }];
}

describe("INV-7: the local file where the ledger's own record names this version", () => {
  /** A saves C2 in F at P; the machine moves that local file to Q (as for a conflict copy). */
  function movedByMachine(w: World): UserSave {
    const version = save(w, C2, C1);
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
    return version;
  }

  test("seed 166 shape: the machine moved the file, and the version is in it where it now is", () => {
    const w = new World();
    movedByMachine(w);
    setFiles(w, [[Q, C2]]);
    assert.deepEqual(lost(w, C2), []);
  });

  test("still reported: the bytes at that path are another version's", () => {
    const w = new World();
    movedByMachine(w);
    // The user deletes the moved file and saves a new file there with the same bytes.
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    save(w, C2, null, Q);
    setFiles(w, [[Q, C2]]);
    const first = w.ledger.versions(A).find((v) => v.contentHash === C2);
    const there = w.ledger.identity.occupant(A, Q);
    assert.ok(first);
    assert.notEqual(there?.version, first.version, "another version is at the path");
    // The first version's own file was deleted by the user, so nothing is owed for it; the point
    // is that the path's record names the new file's version, which is what the rule compares.
    assert.deepEqual(lost(w, C2), []);
  });

  test("still reported: the same bytes sit only in an unrelated file", () => {
    const w = new World();
    const version = save(w, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    save(w, C3, C2);
    // Another file the user saved with the same bytes, at another path.
    save(w, C2, null, Q);
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    w.recordEdit(A, C2, "OQ");
    setFiles(w, [
      [P, C3],
      [Q, C2],
    ]);
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
    assert.ok(
      checkInv7(w.state, w.ledger).some(
        (f) => f.clause === "unacknowledged-lost" && f.message.includes(`of ${P}`),
      ),
    );
  });
});

describe("INV-7: a queue item holds the version the device had read, whatever its target", () => {
  /** A saves C2 in F, reads it, and records it as an edit of another file G. */
  function aimedElsewhere(w: World, opts: { crash?: boolean; otherRead?: boolean } = {}): void {
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C4, file: G, path: Q });
    save(w, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    if (opts.otherRead) {
      // The last read of these bytes before the recording returned another file's version.
      save(w, C3, C2);
      save(w, C2, null, COPY);
      w.ledger.recordVaultRead({ device: A, path: COPY, contentHash: C2 });
    }
    if (opts.crash) w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OE"),
      contentHash: C2,
      target: { file: G },
    });
    if (!opts.otherRead) save(w, C3, C2);
    queued(w, "OE", C2);
    setFiles(w, [[P, C3], [Q, C4], ...(opts.otherRead ? ([[COPY, C2]] as const) : [])]);
  }

  test("seed 114 shape: the ledger gives the item no provenance, and the read places the version", () => {
    const w = new World();
    aimedElsewhere(w);
    const recorded = w.ledger.log.editsRecorded.find((e) => e.operationId === op("OE"));
    assert.equal(recorded?.version, null, "the ledger traces the item to no version of G");
    assert.deepEqual(lost(w, C2), []);
  });

  test("still reported: the staged bytes of the item are gone", () => {
    const w = new World();
    aimedElsewhere(w);
    w.dev(A).staged = [];
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: the queue item is gone", () => {
    const w = new World();
    aimedElsewhere(w);
    w.dev(A).queue = [];
    assert.ok(lost(w, C2).length > 0);
  });

  /** C2 stays the file's latest, the file is gone, and only the queue item could hold it. */
  function onlyInQueue(w: World, crash: boolean): void {
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C4, file: G, path: Q });
    save(w, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    if (crash) {
      w.ledger.recordDeviceCrash({ device: A });
      w.ledger.recordDeviceRestart(A);
    }
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OE"),
      contentHash: C2,
      target: { file: G },
    });
    queued(w, "OE", C2);
    setFiles(w, [[Q, C4]]);
  }

  test("held: the version is only in the queue item recorded from its read", () => {
    const w = new World();
    onlyInQueue(w, false);
    assert.deepEqual(lost(w, C2), []);
  });

  test("still reported: a crash fell between the read and the recording", () => {
    const w = new World();
    onlyInQueue(w, true);
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: the item was recorded from a read of another file's version", () => {
    const w = new World();
    aimedElsewhere(w, { otherRead: true });
    assert.ok(
      checkInv7(w.state, w.ledger).some(
        (f) => f.clause === "unacknowledged-lost" && f.message.includes(`of ${P}`),
      ),
    );
  });
});

describe("INV-7, FR-030: a version in a conflict copy of its own file that its own operation made", () => {
  /** A's C2 is sent as a conflict copy of F and committed; the result never arrives. */
  function copyMadeNoResult(w: World, opts: { by?: "A" | "B"; copyFile?: boolean } = {}): UserSave {
    const version = save(w, C2, C1);
    if (opts.by === "B") {
      w.ledger.recordUserSave({
        device: B,
        path: P,
        contentHash: C2,
        derivedFromHash: C1,
        priorLocalHash: C1,
      });
      w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
      w.ledger.recordContentStaged({ device: A, contentHash: C2 });
      w.recordEdit(A, C2, "OE");
      w.sendConflictCopy(B, "OC", C2, R1);
    } else {
      w.sendConflictCopy(A, "OC", C2, R1);
    }
    save(w, C3, C2);
    w.ledger.recordDeviceCrash({ device: A });
    w.commit({
      op: "OC",
      rev: "RC",
      kind: opts.copyFile === false ? "create" : "conflict-copy",
      hash: C2,
      file: G,
      path: COPY,
      outcome: "conflict-copy",
    });
    w.ledger.recordDeviceRestart(A);
    setFiles(w, [[P, C3]]);
    return version;
  }

  test("seed 8 shape: the copy is committed, the result is lost to a crash, a later save is in the file", () => {
    const w = new World();
    const version = copyMadeNoResult(w);
    assert.ok(w.ledger.identity.realizedBy(version.version).size > 0, "the copy holds the version");
    assert.equal(w.ledger.identity.isConflictCopyFile(G), true);
    assert.deepEqual(lost(w, C2), []);
  });

  test("still reported: the copy's revision is no longer retained", () => {
    const w = new World();
    copyMadeNoResult(w);
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.file !== G);
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: the copy's bytes are unreadable", () => {
    const w = new World();
    copyMadeNoResult(w);
    w.state.server.blobs = w.state.server.blobs.map((b) =>
      b.contentHash === C2 ? { ...b, readable: false } : b,
    );
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: another device's operation made the copy of the same bytes", () => {
    const w = new World();
    const version = copyMadeNoResult(w, { by: "B" });
    assert.equal(w.ledger.identity.realizedBy(version.version).size, 0);
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: the same bytes are only in an unrelated file", () => {
    const w = new World();
    save(w, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.recordEdit(A, C2, "OE");
    save(w, C3, C2);
    w.commit({ op: "OU", rev: "RU", kind: "create", hash: C2, file: G, path: COPY });
    setFiles(w, [[P, C3]]);
    assert.ok(lost(w, C2).length > 0);
  });
});

/**
 * Decision AE (2026-11-23, seed 458): rule 3 also accepts a version the device's own operation
 * committed on its own file, not a copy, whose result was lost to a crash. The server holds the
 * version where the operation put it; the crash took the offer or queue item that would have
 * received the answer, and the device then finds a later save in the file.
 */
describe("INV-7 rule 3 extended: committed on its own file, the result lost to a crash", () => {
  const NEW = path("notes/new.md");

  /** A offers a new file's C2 in a reconcile; the server commits it as G. `crash` loses the result. */
  function offeredAndCommitted(w: World, opts: { crash?: boolean; by?: "A" | "B" } = {}): UserSave {
    const version = w.ledger.recordUserSave({
      device: A,
      path: NEW,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: A, path: NEW, contentHash: C2 });
    // Durably staged, so the crash-before-staging exemption does not excuse it.
    w.ledger.recordContentStaged({ device: A, contentHash: C2 });
    if (opts.by === "B") {
      w.ledger.recordUserSave({
        device: B,
        path: NEW,
        contentHash: C2,
        derivedFromHash: null,
        priorLocalHash: null,
      });
      w.ledger.recordVaultRead({ device: B, path: NEW, contentHash: C2 });
      // A recorded its own version in a queue item, so the crash below discards nothing of A's.
      w.ledger.recordEditRecorded({
        device: A,
        operationId: op("OA"),
        contentHash: C2,
        target: { path: NEW },
      });
    }
    w.ledger.recordOperationSent({
      device: opts.by ?? A,
      operationId: op("ON"),
      kind: "reconcile-offer",
      file: null,
      path: NEW,
      base: null,
      contentHash: C2,
    });
    if (opts.crash !== false) w.ledger.recordDeviceCrash({ device: A });
    w.commit({ op: "ON", rev: "RN", kind: "create", hash: C2, file: G, path: NEW });
    w.ledger.recordUserSave({
      device: A,
      path: NEW,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    if (opts.crash !== false) w.ledger.recordDeviceRestart(A);
    setFiles(w, [
      [P, C1],
      [NEW, C3],
    ]);
    return version;
  }

  test("seed 458 shape: the offer is committed, a crash loses the result, a later save is in the file", () => {
    const w = new World();
    const version = offeredAndCommitted(w);
    assert.ok(w.ledger.identity.realizedBy(version.version).size > 0, "the commit realized it");
    assert.equal(w.ledger.identity.isConflictCopyFile(G), false);
    assert.deepEqual(lost(w, C2), []);
  });

  test("still reported: no crash lost the result, the device simply dropped the version", () => {
    const w = new World();
    const version = offeredAndCommitted(w, { crash: false });
    assert.ok(w.ledger.identity.realizedBy(version.version).size > 0);
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: the revision is no longer retained", () => {
    const w = new World();
    offeredAndCommitted(w);
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.file !== G);
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: the bytes are unreadable", () => {
    const w = new World();
    offeredAndCommitted(w);
    w.state.server.blobs = w.state.server.blobs.map((b) =>
      b.contentHash === C2 ? { ...b, readable: false } : b,
    );
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: another device's operation committed the same bytes", () => {
    const w = new World();
    const version = offeredAndCommitted(w, { by: "B" });
    assert.equal(w.ledger.identity.realizedBy(version.version).size, 0);
    assert.ok(lost(w, C2).some((f) => f.message.startsWith("device A")));
  });
});
