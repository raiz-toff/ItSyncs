/**
 * Decision AD with FR-074 in the ledger (seed 4001, device A): the user moved F from P to Q before A
 * took F's delete in, and saved it there; F was live again when A took the entries in, so A wrote F at
 * P and sends the user's file at Q as a new one. The create carries what the user saved over F's last
 * content before the delete.
 *
 * Still reported: the delete taken in before the move. A file the user never moved there is its own.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { clauses, commitsNew, queue, read, save, sendCreate, webChange } from "./history-kit.js";
import { A, C1, C2, E1, F, file, P, path, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const G = file("G");

interface Options {
  readonly moved?: boolean;
  readonly takenInFirst?: boolean;
}

function world(options: Options = {}): World {
  const w = new World();
  webChange(w, "RD", "delete", F, P);
  const entry = w.state.server.journal.at(-1);
  assert.ok(entry);
  webChange(w, "RV", "revival", F, P);
  const takeIn = (): void => {
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: entry.seq });
  };
  if (options.takenInFirst) takeIn();
  const moved = options.moved ?? true;
  if (moved) {
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  }
  save(w, Q, C2, moved ? C1 : null);
  if (!options.takenInFirst) takeIn();
  read(w, Q, C2);
  queue(w, "OC", { path: Q }, C2);
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  sendCreate(w, "OC", Q, C2);
  commitsNew(w, "OC", Q, C2, G);
  return w;
}

test("seed 4001: the create of what the user saved after the move is explained", () => {
  assert.deepEqual(clauses(world()), []);
});

test("still reported: the delete was taken in before the move", () => {
  assert.ok(clauses(world({ takenInFirst: true })).length > 0);
});

test("a file the user never moved there is a file of its own", () => {
  const w = world({ moved: false });
  assert.notEqual(w.ledger.identity.linkOf(G), w.ledger.identity.linkOf(F));
});
