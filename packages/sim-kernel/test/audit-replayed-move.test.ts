/**
 * AUDIT: expected to FAIL on this branch.
 *
 * Target: the `move` case of `GhostIdentity.#judgeSent` (packages/sim-kernel/src/ghost/identity.ts)
 * with `GhostLedger.userMoved` (packages/sim-kernel/src/ghost/ledger.ts), from the foundation
 * commit 6d5c8c6 ("track user work by harness-assigned identity"); commit a06607e
 * (`#movedToCopy`) reuses the same test for a move of a conflict copy.
 *
 * Wrong behaviour: the user renames a file P -> Q and later Q -> S on device A; the device sends
 * both moves and the server commits them. Then, with no user action at all, the device sends a
 * third move of the file back to Q (a replay of the first rename), the server commits it, and the
 * device moves the local file back to Q. The user's file is no longer where the user put it, on
 * the server and on every device.
 *
 * `userMoved` asks only that the user once moved this file to that path on this device before the
 * send: `move.toPath === toPath && move.at < before`. The move is never used up (a delete is:
 * `#spentDeleteAsks`), and it need not be the user's latest move of the file, so one rename
 * explains any number of device moves to its target, at any later time (rule G9).
 *
 * Expected: INV-7 G4:no-provenance for the third move ("the user never moved this file to ...").
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RevisionId, VaultPath } from "@obsidockd/protocol";
import { checkRunInvariants } from "#src/invariants/index.js";
import { A, C1, F, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const S = path("later/a.md");

/** Device A sends a move of F to `to`; the server commits it and tells A. */
function deviceMove(w: World, id: string, name: string, base: RevisionId, to: VaultPath): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "move",
    file: F,
    path: to,
    base,
    contentHash: null,
  });
  w.commit({ op: id, rev: name, kind: "move", hash: C1, path: to });
  w.decide(A, id, "move", "committed", { base, path: to, revisions: [rev(name)] });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev(name), path: to });
  // The fixture's commit leaves the plain file at the old path; the server moved it.
  w.state.server.plainFiles = [{ path: to, kind: "file", contentHash: C1 }];
}

function run(replay: boolean): World {
  const w = new World();
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  deviceMove(w, "M1", "R2", R1, Q);
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: S, leavesSyncedSet: false });
  deviceMove(w, "M2", "R3", rev("R2"), S);
  if (replay) {
    // No user action. The device moves the file back to Q, on the server and then locally.
    deviceMove(w, "M3", "R4", rev("R3"), Q);
    w.ledger.recordLocalMove({ device: A, fromPath: S, toPath: Q, contentHash: C1 });
  }
  w.syncDevices();
  return w;
}

const clauses = (w: World): string[] =>
  checkRunInvariants(w.state, w.ledger).map((f) => `${f.invariant} ${f.clause}`);

describe("AUDIT G4/G9: a device replays an old rename of the user's", () => {
  test("control: the two moves the user made are clean", () => {
    assert.deepEqual(clauses(run(false)), []);
  });

  test("a third move back to the first target, which the user never asked for, is reported", () => {
    const found = clauses(run(true));
    assert.ok(
      found.includes("INV-7 G4:no-provenance"),
      `the replayed move was accepted; every finding of the whole checker: ${JSON.stringify(found)}`,
    );
  });
});
