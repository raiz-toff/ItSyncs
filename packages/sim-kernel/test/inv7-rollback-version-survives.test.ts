/**
 * INV-7 `unacknowledged-lost` (seed 277 at 197 actions), decision T: the same rollback rules excuse
 * INV-7 and INV-10. A version of the device's file was never acknowledged and the device's own
 * file no longer holds it; a server rollback removed a revision of the file's family holding those
 * bytes; the bytes survive in a readable live server file and in a local file on this device.
 *
 * Still reported: no rollback removed the version, a rollback that took the bytes only from an
 * unrelated file, a rollback with a remaining holder whose bytes are not reachable, a rollback
 * that came before the save, bytes in no live server file, and bytes in no local file.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/device.js";
import { A, C1, C2, file, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const COPY = path("notes/copy.md");

const lost = (w: World) =>
  checkInv7(w.state, w.ledger).filter(
    (f) => f.clause === "unacknowledged-lost" && f.message.includes(C2),
  );

function dropRevision(w: World, revisionName: string, hash: ContentHash): void {
  w.state.server.revisions = w.state.server.revisions.filter(
    (r) => String(r.revisionId) !== String(rev(revisionName)),
  );
  if (!w.state.server.revisions.some((r) => r.contentHash === hash)) {
    w.state.server.blobs = w.state.server.blobs.filter((b) => b.contentHash !== hash);
  }
}

/**
 * A saved C2 at P; a conflict copy RC of F holding C2 was committed (its result never recorded as an
 * acknowledgement), and a rollback then removed RC.
 */
function saved(holders: { device: string; path: typeof P | null; inQueue: boolean }[] = []): World {
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.sendConflictCopy(A, "OC", C2, R1);
  w.commit({
    op: "OC",
    rev: "RC",
    kind: "conflict-copy",
    hash: C2,
    file: G,
    path: COPY,
    outcome: "conflict-copy",
  });
  dropRevision(w, "RC", C2);
  w.ledger.recordRollback({
    removedRevisions: [rev("RC")],
    removedHashes: [{ contentHash: C2, holders }],
    removedUndoPoints: [],
  });
  return w;
}

/** The bytes live on in a plain file the server committed as file H, and on A beside the version. */
function survives(w: World, server = true, local = true): void {
  if (server) {
    w.commit({ op: "OD", rev: "RD", kind: "server-disk", hash: C2, file: file("H"), path: COPY });
  }
  w.dev(A).files = [{ path: P, contentHash: C1 }];
  if (local) w.dev(A).files.push({ path: COPY, contentHash: C2 });
}

describe("INV-7 decision T: a rolled-back version whose bytes survive", () => {
  test("accepted: a rollback removed it and the bytes survive on the server and on the device", () => {
    const w = saved();
    survives(w);
    assert.deepEqual(lost(w), []);
  });
});

describe("INV-7 decision T: still reported", () => {
  test("the bytes are in no live server file", () => {
    const w = saved();
    survives(w, false, true);
    assert.equal(lost(w).length, 1);
  });

  test("the bytes are in no local file of the device", () => {
    const w = saved();
    survives(w, true, false);
    assert.equal(lost(w).length, 1);
  });

  test("the bytes are on no device and in no live server file", () => {
    const w = saved();
    survives(w, false, false);
    assert.equal(lost(w).length, 1);
  });

  test("a holder remains and the bytes are reachable only on an unrelated file", () => {
    const w = saved([{ device: A, path: P, inQueue: false }]);
    survives(w);
    assert.equal(lost(w).length, 1);
  });

  test("the rollback took the bytes only from an unrelated file", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.commit({
      op: "OU",
      rev: "RU",
      kind: "create",
      hash: C2,
      file: G,
      path: path("archive/a.md"),
    });
    w.ledger.recordRollback({
      removedRevisions: [rev("RU")],
      removedHashes: [{ contentHash: C2, holders: [] }],
      removedUndoPoints: [],
    });
    survives(w);
    assert.equal(lost(w).length, 1);
  });

  test("the rollback came before the version was saved", () => {
    const w = new World();
    w.commit({ op: "O0", rev: "R0", kind: "edit", hash: C2 });
    dropRevision(w, "R0", C2);
    w.ledger.recordRollback({
      removedRevisions: [rev("R0")],
      removedHashes: [{ contentHash: C2, holders: [] }],
      removedUndoPoints: [],
    });
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    survives(w);
    assert.equal(lost(w).length, 1);
  });
});
