/**
 * G8 after a rollback (INV-6; seed 647 at 30 actions, restore profile).
 *
 * A copy of the store taken while the head was H is the store as it stood until the next commit,
 * so its next sequence already holds the restart gap of every server start in that time (data-model
 * N5). A server restored from it adds one more gap when it starts again. Before the fix the ledger
 * counted only the starts after the rollback, so the restored server's first sequence was reported
 * as an unexplained jump.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Seq } from "@obsidockd/protocol";
import { GhostLedger } from "#src/ghost/ledger.js";
import { C1, check, E1, file, op, P, rev } from "./invariant-fixtures.js";

const GAP = (1n << 33n) - 5n;

function commit(ledger: GhostLedger, seq: bigint, name: string): void {
  ledger.recordCommit({
    epoch: E1,
    seq: seq as Seq,
    check: check(`check-${seq}`),
    kind: "create",
    operationId: op(`O-${name}`),
    revisions: [
      {
        revisionId: rev(`R-${name}`),
        file: file(`F-${name}`),
        ordinal: 1,
        contentHash: C1,
        path: P,
        state: "live",
        origin: "device",
        role: "current",
      },
    ],
    plainChangePaths: [],
  });
}

function jumps(ledger: GhostLedger): string[] {
  return ledger.identity.findings
    .filter((f) => f.clause === "G8:sequence-jump")
    .map((f) => f.message);
}

test("INV-6 G8: a restored copy carries the gap of a start made while its head stood, and the next start adds one", () => {
  const ledger = new GhostLedger();
  ledger.recordServerStart();
  commit(ledger, 1n, "1");
  commit(ledger, 2n, "2");
  ledger.recordServerStart(); // its gap is in every copy taken while the head is 2
  commit(ledger, 2n + GAP, "lost");
  ledger.recordRollback({
    removedRevisions: [rev("R-lost")],
    removedHashes: [],
    removedUndoPoints: [],
  });
  ledger.recordServerStart();
  commit(ledger, 2n + 2n * GAP, "after");
  assert.deepEqual(jumps(ledger), []);
});

test("INV-6 G8 near miss: a start in the history the rollback removed carries no gap", () => {
  const ledger = new GhostLedger();
  ledger.recordServerStart();
  commit(ledger, 1n, "1");
  commit(ledger, 2n, "2");
  commit(ledger, 3n, "lost-1"); // the head moved on before the start
  ledger.recordServerStart();
  commit(ledger, 3n + GAP, "lost-2");
  ledger.recordRollback({
    removedRevisions: [rev("R-lost-1"), rev("R-lost-2")],
    removedHashes: [],
    removedUndoPoints: [],
  });
  ledger.recordServerStart();
  commit(ledger, 2n + 2n * GAP, "after");
  assert.equal(jumps(ledger).length, 1);
});

test("INV-6 G8: after an earlier rollback to the same head, a start made while the head stood there again is carried", () => {
  const ledger = new GhostLedger();
  ledger.recordServerStart();
  commit(ledger, 1n, "1");
  commit(ledger, 2n, "lost-1");
  ledger.recordRollback({
    removedRevisions: [rev("R-lost-1")],
    removedHashes: [],
    removedUndoPoints: [],
  });
  ledger.recordServerStart(); // the head is 1 again, and this start's gap is in its copy
  commit(ledger, 1n + GAP, "lost-2");
  ledger.recordRollback({
    removedRevisions: [rev("R-lost-2")],
    removedHashes: [],
    removedUndoPoints: [],
  });
  ledger.recordServerStart();
  commit(ledger, 1n + 2n * GAP, "after");
  assert.deepEqual(jumps(ledger), []);
});

/** Rollbacks back to head 1, each after a start and one commit the next rollback removes. */
function restoredAgainAndAgain(rollbacks: number): GhostLedger {
  const ledger = new GhostLedger();
  ledger.recordServerStart();
  commit(ledger, 1n, "1");
  commit(ledger, 2n, "lost-0");
  for (let n = 1; n <= rollbacks; n++) {
    ledger.recordRollback({
      removedRevisions: [rev(`R-lost-${n - 1}`)],
      removedHashes: [],
      removedUndoPoints: [],
    });
    ledger.recordServerStart();
    commit(ledger, 1n + BigInt(n) * GAP, `lost-${n}`);
  }
  return ledger;
}

test("INV-6 G8: the starts an earlier copy at the head already carried are in every later copy of it (seeds 2007, 2867)", () => {
  const ledger = restoredAgainAndAgain(3);
  ledger.recordRollback({
    removedRevisions: [rev("R-lost-3")],
    removedHashes: [],
    removedUndoPoints: [],
  });
  ledger.recordServerStart();
  commit(ledger, 1n + 4n * GAP, "after");
  assert.deepEqual(jumps(ledger), []);
});

test("INV-6 G8 near miss: after several rollbacks to a head, one gap more than the starts made while it stood is a jump", () => {
  const ledger = restoredAgainAndAgain(3);
  ledger.recordRollback({
    removedRevisions: [rev("R-lost-3")],
    removedHashes: [],
    removedUndoPoints: [],
  });
  ledger.recordServerStart();
  commit(ledger, 1n + 5n * GAP, "after");
  assert.match(jumps(ledger).at(-1) ?? "", new RegExp(`sequence ${1n + 5n * GAP} `));
});

test("INV-6 G8 near miss: starts carried at one head are not carried by a copy at another head", () => {
  const ledger = new GhostLedger();
  ledger.recordServerStart();
  commit(ledger, 1n, "1");
  commit(ledger, 2n, "2");
  ledger.recordServerStart(); // in the copies at head 2 only
  commit(ledger, 2n + GAP, "lost-1");
  ledger.recordRollback({
    removedRevisions: [rev("R-lost-1")],
    removedHashes: [],
    removedUndoPoints: [],
  });
  ledger.recordRollback({
    removedRevisions: [rev("R-2")],
    removedHashes: [],
    removedUndoPoints: [],
  });
  ledger.recordServerStart();
  commit(ledger, 1n + 2n * GAP, "after");
  assert.equal(jumps(ledger).length, 1);
});
