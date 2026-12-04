/**
 * Owner decision BD with the device's own move of a pulled entry, in the ledger (seed 1981, device
 * A; two copies are kept and the device stays as it is). Device A applies a pulled move of F to X and
 * crashes before it durably commits anything. While it is down the user saves the file at X. The
 * restarted device finds bytes at X it did not leave there and sends a create for them.
 *
 * Still reported: the device had committed after the move, so it knew the file there; no crash
 * between the move and the save; and a save made after the restart.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clauses,
  commitsNew,
  crash,
  delivered,
  inFamily,
  queue,
  REPORTED,
  read,
  restart,
  save,
  sendCreate,
  webChange,
} from "./history-kit.js";
import { A, C1, C2, F, file, P, path, World } from "./invariant-fixtures.js";

const X = path("notes/b.md");
const G = file("G");

function world(options: { committed?: boolean; savedUp?: boolean; crashed?: boolean } = {}): World {
  const w = new World();
  webChange(w, "RM", "move", F, X);
  delivered(w, "RM", "move", F, X);
  w.ledger.noteDeviceCommit(A);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C1 });
  if (options.committed) w.ledger.noteDeviceCommit(A);
  if (options.crashed ?? true) crash(w);
  if (options.savedUp) restart(w);
  save(w, X, C2, C1);
  if (!options.savedUp) restart(w);
  read(w, X, C2);
  queue(w, "OC", { path: X }, C2);
  sendCreate(w, "OC", X, C2);
  commitsNew(w, "OC", X, C2, G);
  return w;
}

test("seed 1981: the create continues the logical file", () => {
  const w = world();
  assert.deepEqual(clauses(w), []);
  assert.ok(inFamily(w, F, G));
});

for (const [why, options] of [
  ["the device committed between the move and the crash", { committed: true }],
  ["the save was made after the restart", { savedUp: true }],
  ["no crash came between the move and the save", { crashed: false }],
] as const) {
  test(`still reported: ${why}`, () => {
    assert.ok(clauses(world(options)).includes(REPORTED));
  });
}
