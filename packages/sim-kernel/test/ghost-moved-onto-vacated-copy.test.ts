/**
 * Decision F2 behind a conflict copy (seed 351 at 17 actions, device B). Device A has a queued
 * edit of F at P. While A is down the user deletes P and moves synced file B onto it; at the
 * restart A sends B's bytes as an edit of F (decision F2), queued behind the earlier edit. That
 * earlier edit ends as a conflict copy G, and the later edit follows the copy (FR-030). The F2
 * version continues the bytes A last saw at P, F's queued version, which the copy holds, so the
 * edit of G traces. Still reported: the same edit when A took the delete and the move in, and an
 * edit of G carrying bytes read at another path.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import {
  A,
  B,
  C1,
  C2,
  C3,
  C4,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("notes/b.md");
const FB = file("FB");
const G = file("G");
const COPY = path("notes/a-copy.md");
const Z = path("daily/z.md");

/** A world where both devices also hold B at Q, synced as server file FB with content C3. */
function twoFiles(): World {
  const w = new World();
  w.commit({ op: "OB", rev: "RB", kind: "create", hash: C3, file: FB, path: Q });
  for (const device of [A, B]) w.ledger.recordSeedFile({ device, path: Q, contentHash: C3 });
  w.syncDevices();
  return w;
}

function edited(w: World, at: typeof P, hash: ContentHash, from: ContentHash | null, id: string) {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op(id),
    contentHash: hash,
    target: { file: F },
  });
  return from;
}

/** A queues an edit C2 of F; then, down or not, the user deletes P and moves B onto it. */
function f2BehindEdit(down: boolean): World {
  const w = twoFiles();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  edited(w, P, C2, C1, "OF");
  if (down) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  if (down) {
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
  }
  return w;
}

/** A's earlier edit becomes conflict copy G, then A sends the later edit, read at `at`, to G. */
function copyThenEdit(w: World, at = P, hash: ContentHash = C3): string[] {
  edited(w, at, hash, null, "OE");
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "OC", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.acknowledge(A, "OC", "conflict-copy", rev("RG"), C2);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: COPY,
    base: rev("RG"),
    contentHash: hash,
  });
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

describe("decision F2 behind a conflict copy (FR-030)", () => {
  test("the F2 edit that follows the copy traces to the bytes moved onto the path", () => {
    assert.deepEqual(copyThenEdit(f2BehindEdit(true)), []);
  });

  test("still reported: the same edit when the device took the delete and the move in", () => {
    assert.notDeepEqual(copyThenEdit(f2BehindEdit(false)), []);
  });

  test("still reported: an edit of the copy carrying bytes read at another path", () => {
    const w = f2BehindEdit(true);
    w.ledger.recordUserSave({
      device: A,
      path: Z,
      contentHash: C4,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    assert.ok(copyThenEdit(w, Z, C4).includes("G3:conflicting-link"));
  });
});
