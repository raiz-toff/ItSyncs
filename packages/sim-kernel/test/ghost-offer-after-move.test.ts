/**
 * FR-068: a cold-start reconcile freezes the content of every queued create and edit at the path
 * after the queued moves, and discards the queued moves and deletes unsent. So a device can offer
 * bytes it read at one path at a later path of the same file, even after the user deleted the file
 * there (seed 11 at 39 actions). The checker accepts an offer at a path the logical file had on
 * that device after the read. Still reported: an offer at a path the file never had on that device,
 * an offer of bytes the device never read, and the same later path for a plain create.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { GhostLedger } from "#src/ghost/ledger.js";
import { A, C1, C2, op, path } from "./invariant-fixtures.js";

const INBOX = path("inbox.md");
const MOVED = path("notes/b.md");
const ELSEWHERE = path("notes/c.md");

/** Device A saves inbox.md and queues its create, moves it to notes/b.md, then deletes it. */
function savedMovedDeleted(): GhostLedger {
  const ledger = new GhostLedger();
  ledger.recordUserSave({
    device: A,
    path: INBOX,
    contentHash: C1,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  ledger.recordVaultRead({ device: A, path: INBOX, contentHash: C1 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C1,
    target: { path: INBOX },
  });
  ledger.recordUserMove({ device: A, fromPath: INBOX, toPath: MOVED, leavesSyncedSet: false });
  ledger.recordUserDelete({ device: A, path: MOVED, localHash: C1 });
  return ledger;
}

function send(
  ledger: GhostLedger,
  kind: "reconcile-offer" | "create",
  at: VaultPath,
  hash: ContentHash = C1,
  id = "OC",
): string[] {
  ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind,
    file: null,
    path: at,
    base: null,
    contentHash: hash,
    ...(kind === "reconcile-offer" ? { fromQueuedOperation: true } : {}),
  });
  return ledger.identity.findings.map((finding) => finding.clause);
}

describe("an offer of a queued create at the path its queued moves took it to (FR-068)", () => {
  test("is traced to the read, though the user deleted the file there", () => {
    assert.deepEqual(send(savedMovedDeleted(), "reconcile-offer", MOVED), []);
  });

  test("is traced to the read under a new operation ID, after the queued create was sent", () => {
    const ledger = savedMovedDeleted();
    assert.deepEqual(send(ledger, "create", INBOX), []);
    assert.deepEqual(send(ledger, "reconcile-offer", MOVED, C1, "OF"), []);
  });

  test("still reported: under a new operation ID, an offer at a path the file never had", () => {
    const ledger = savedMovedDeleted();
    assert.deepEqual(send(ledger, "reconcile-offer", ELSEWHERE, C1, "OF"), ["G4:no-provenance"]);
  });

  test("still reported: an offer at a path the file never had on that device", () => {
    assert.deepEqual(send(savedMovedDeleted(), "reconcile-offer", ELSEWHERE), ["G4:no-provenance"]);
  });

  test("still reported: an offer of bytes the device never read", () => {
    assert.deepEqual(send(savedMovedDeleted(), "reconcile-offer", MOVED, C2, "OX"), [
      "G4:no-provenance",
    ]);
  });

  test("still reported: a plain create at that later path", () => {
    assert.deepEqual(send(savedMovedDeleted(), "create", MOVED), ["G4:no-provenance"]);
  });
});
