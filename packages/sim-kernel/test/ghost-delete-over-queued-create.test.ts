/**
 * FR-045 in the ledger (user-choices seed 771). A queued a create at P. The file there left unseen, and the user
 * saved another one, which A queued as an edit of that create, and deleted it. A queues a delete of the create:
 * it takes in the user's delete at P, though the ledger has that file as another logical file.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { crash, queue, read, restart, save, userMove } from "./history-kit.js";
import { A, C1, C2, C3, op, path, World } from "./invariant-fixtures.js";

const N = path("notes/n.md");

interface Shape {
  readonly edited?: typeof C3 | null;
  readonly item?: "delete" | "move" | "none";
  readonly savedAgain?: boolean;
}

/** Whether the user's delete of the second file is judged never taken in. */
function unseen(shape: Shape = {}): boolean {
  const { edited = C3, item = "delete", savedAgain = false } = shape;
  const w = new World();
  save(w, N, C2, null);
  read(w, N, C2);
  queue(w, "OC", { path: N }, C2);
  userMove(w, N, path("daily/n.md"));
  save(w, N, C3, null);
  read(w, N, C3);
  if (edited !== null) {
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OE"),
      contentHash: edited,
      target: { queued: op("OC") },
    });
  }
  const removal = w.ledger.recordUserDelete({ device: A, path: N, localHash: C3 });
  if (savedAgain) save(w, N, C1, null);
  if (item !== "none") {
    w.ledger.recordPathOperationQueued({ device: A, files: [], queued: [op("OC")], kind: item });
  }
  crash(w);
  restart(w);
  return w.ledger.isUnobserved(removal);
}

describe("a delete of a queued create that holds the deleted file's bytes as an edit", () => {
  test("takes the user's delete in", () => {
    assert.equal(unseen(), false);
  });

  for (const [name, shape] of [
    ["no delete was queued", { item: "none" }],
    ["a move was queued", { item: "move" }],
    ["no edit was queued on the create", { edited: null }],
    ["the edit on the create carries other bytes", { edited: C1 }],
    ["the user saved there again", { savedAgain: true }],
  ] as [string, Shape][]) {
    test(`near miss: ${name}`, () => {
      assert.equal(unseen(shape), true);
    });
  }
});
