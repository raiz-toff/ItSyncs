/**
 * Decision H with FR-042 in the ledger (seed 1109, device C). The device's own move takes a held file
 * F into a folder it excludes while content of F is still queued, so it keeps F bound there until
 * that is decided. A save the user makes there under the rule is a save of F's local file, not the
 * start of a file of the user's own: once the user deletes it while the device is down, a file the
 * device finds at the path where it reports F missing is F returning.
 *
 * Near miss: with nothing queued, or the queued content acknowledged, the save starts the user's own
 * file, as before (`ghost-left-under-rule.test.ts`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, C2, C3, F, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const X = path("archive/a.md");

function ownFileStarted(
  queued: "no" | "yes" | "acknowledged" | "acknowledged after the move",
): boolean {
  const w = new World();
  w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  const save = (at: typeof P, hash: typeof C1, over: typeof C1) =>
    w.ledger.recordUserSave({
      device: A,
      path: at,
      contentHash: hash,
      derivedFromHash: over,
      priorLocalHash: over,
    });
  if (queued !== "no") {
    save(P, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OE"),
      contentHash: C2,
      target: { file: F },
    });
  }
  const acknowledged = (): void => {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: F,
      path: P,
      base: R1,
      contentHash: C2,
    });
    w.commit({ op: "OE", rev: "R2", kind: "edit", hash: C2 });
    w.acknowledge(A, "OE", "committed", rev("R2"), C2);
  };
  if (queued === "acknowledged") acknowledged();
  const held = queued === "no" ? C1 : C2;
  const live = queued === "acknowledged" ? C2 : C1;
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: live, path: X });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: X });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: held });
  if (queued === "acknowledged after the move") acknowledged();
  save(X, C3, held);
  return w.ledger.identity.occupant(A, X)?.logical !== w.ledger.identity.linkOf(F);
}

test("content of the file is still queued: the save there is the server file's", () => {
  assert.equal(ownFileStarted("yes"), false);
});

test("user-choices seed 750: so it is when that content is acknowledged after the move", () => {
  assert.equal(ownFileStarted("acknowledged after the move"), false);
});

test("near miss: nothing is queued, so the save starts the user's own file", () => {
  assert.equal(ownFileStarted("no"), true);
});

test("near miss: the queued content was acknowledged, so the save starts the user's own file", () => {
  assert.equal(ownFileStarted("acknowledged"), true);
});
