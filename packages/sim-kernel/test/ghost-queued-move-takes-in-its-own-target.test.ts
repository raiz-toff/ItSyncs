/**
 * Owner decisions F and F2 with a queued move item that names one hop (seed 376, device B; G3).
 * The user moved a synced file twice while the device was not taking moves in: P to M, then M to
 * Z. The device durably queued one move item for the file, to M. That item takes in the first
 * move only: the device never learned of the move to Z, so it is judged unobserved, and the file
 * is a new logical file at Z (a file the user then saves at M is no longer blocked by it).
 *
 * The target paths of an item are what the device queued, read from its durable queue item by the
 * harness at queue time. Still taken in: an item (move, or folder move) that targets the user's
 * final path takes in both hops (seed 34), an item whose recorder named no targets, and a single
 * move whose target the item names.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { A, F, P, path, World } from "./invariant-fixtures.js";

const M = path("daily/m.md");
const Z = path("todo.md");

function crashAndRestart(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

/** The user moves the file P to M and on to Z; the device then queues an item; judged at a crash. */
function twoMoves(
  kind: "move" | "folder-move" | "delete",
  toPaths: readonly VaultPath[] | undefined,
  queueBetween = false,
): { w: World; file: string | null } {
  const w = new World();
  const first = w.ledger.recordUserMove({
    device: A,
    fromPath: P,
    toPath: M,
    leavesSyncedSet: false,
  });
  const queue = (): void =>
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [F],
      queued: [],
      kind,
      ...(toPaths === undefined ? {} : { toPaths }),
    });
  if (queueBetween) queue();
  w.ledger.recordUserMove({ device: A, fromPath: M, toPath: Z, leavesSyncedSet: false });
  if (!queueBetween) queue();
  crashAndRestart(w);
  const logical = first.logical === null ? null : w.ledger.identity.canonical(first.logical);
  return { w, file: logical };
}

const occupant = (w: World): string | null | undefined =>
  w.ledger.identity.occupant(A, Z)?.logical ?? null;

describe("a queued move item takes in only the user move it targets", () => {
  test("seed 376: an item to the first hop's target leaves the second hop unobserved", () => {
    const { w, file } = twoMoves("move", [M]);
    assert.notEqual(occupant(w), file, "the file at the final path is a new logical file");
  });

  test("near miss, seed 34: an item to the final path takes in both hops", () => {
    const { w, file } = twoMoves("move", [Z]);
    assert.equal(occupant(w), file);
  });

  test("near miss: a folder-move item with a member to the final path takes in both hops", () => {
    const { w, file } = twoMoves("folder-move", [path("other/x.md"), Z]);
    assert.equal(occupant(w), file);
  });

  test("near miss: an item whose recorder named no targets takes in as before", () => {
    const { w, file } = twoMoves("move", undefined);
    assert.equal(occupant(w), file);
  });

  test("near miss: a delete item queued after both moves takes in as before", () => {
    const { w, file } = twoMoves("delete", undefined);
    assert.equal(occupant(w), file);
  });

  test("near miss: an item to a path the file never passed through takes in neither hop", () => {
    const { w, file } = twoMoves("move", [path("elsewhere.md")]);
    assert.notEqual(occupant(w), file);
  });
});
