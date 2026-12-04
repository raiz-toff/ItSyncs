/**
 * FR-130 and FR-030 (seed 1573 at 58 actions). Device A's edit of F ended as conflict copy G, so
 * A's local file is G while the ledger keeps it under F's logical file. The user deletes that local
 * file and saves a new one at its path before A's delete check runs; the check finds a file, A
 * queues no delete, and the new file is sent as an edit of G. That is the same file saved again
 * (FR-130), as for a file that is no copy (`ghost-delete-check-occupied.test.ts`).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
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

const G = file("G");
const Q = path("notes/a-copy.md");
const OTHER = path("notes/other.md");
const RG1 = rev("RG1");

/** A's C2 ends as copy G at Q, and A moves its file there. F is not fetched yet. */
function adopted(w: World): void {
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
}

/** The user deletes the adopted copy at Q on A, and saves a new file holding C4 at `at`. */
function deleteThenSave(w: World, at: VaultPath = Q): void {
  w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: C4,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function check(w: World, found: ContentHash | null): void {
  w.ledger.recordVaultHash({ device: A, path: Q, contentHash: found });
}

/** A reads C4 at `at` and sends it as an edit of G. */
function sendEdit(w: World, at: VaultPath = Q): string[] {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: C4 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C4,
    target: { file: G },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: Q,
    base: RG1,
    contentHash: C4,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

describe("the delete check of an adopted conflict copy found a file at the path (FR-130, FR-030)", () => {
  test("the new file may be sent as an edit of the copy", () => {
    const w = new World();
    adopted(w);
    deleteThenSave(w);
    check(w, C4);
    assert.deepEqual(sendEdit(w), []);
    const removal = w.ledger.log.deletes.at(-1);
    assert.ok(removal !== undefined && w.ledger.isUnobserved(removal), "judged never taken in");
  });

  test("still reported: the check found the path empty, so the delete was the device's to send", () => {
    const w = new World();
    adopted(w);
    deleteThenSave(w);
    check(w, null);
    assert.notDeepEqual(sendEdit(w), []);
  });

  test("still reported: no check was made", () => {
    const w = new World();
    adopted(w);
    deleteThenSave(w);
    assert.notDeepEqual(sendEdit(w), []);
  });

  test("still reported: the device durably queued the delete of the copy", () => {
    const w = new World();
    adopted(w);
    deleteThenSave(w);
    check(w, C4);
    w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "delete" });
    assert.notDeepEqual(sendEdit(w), []);
  });

  test("still reported: the new file stands at another path", () => {
    const w = new World();
    adopted(w);
    deleteThenSave(w, OTHER);
    check(w, C4);
    assert.notDeepEqual(sendEdit(w, OTHER), []);
  });

  test("still reported: the user did not delete the copy; the file saved is another one", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserSave({
      device: A,
      path: OTHER,
      contentHash: C4,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    check(w, C2);
    assert.notDeepEqual(sendEdit(w, OTHER), []);
  });

  test("still reported: the user deleted the original's own file, and the new file there is sent to the copy", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C4,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultHash({ device: A, path: P, contentHash: C4 });
    assert.notDeepEqual(sendEdit(w, P), []);
  });
});
