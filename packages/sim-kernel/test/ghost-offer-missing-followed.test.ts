/**
 * FR-068 with FR-119 (seed 1512, device A), under decisions P, AB and J. A holds a queued save of F
 * made at P. While A is down the user moves the file to Q. A records F missing and keeps its
 * binding, which a pulled move takes to Y. F is then deleted on the server, and A's cold-start
 * reconcile offers the queued save where its binding was, at Y: the server commits a second file.
 *
 * Still reported: the delivery of the move came before the user's move, a later delivery names
 * another path, the user moved the file while the device ran and it queued the move, and an offer at
 * a path no delivery named.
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
  sendOffer,
  userMove,
  webChange,
} from "./history-kit.js";
import { A, C1, C2, F, file, P, path, World } from "./invariant-fixtures.js";

const Q = path("archive/b.md");
const Y = path("daily/c.md");
const Z = path("daily/z.md");
const G = file("G");

interface Options {
  readonly deliveredFirst?: boolean;
  readonly movedAgain?: boolean;
  readonly running?: boolean;
  readonly offeredAt?: typeof P;
}

function world(options: Options = {}): World {
  const w = new World();
  save(w, P, C2, C1);
  read(w, P, C2);
  queue(w, "OE", { file: F }, C2);
  if (options.deliveredFirst) {
    webChange(w, "RM", "move", F, Y);
    delivered(w, "RM", "move", F, Y);
  }
  if (!options.running) crash(w);
  userMove(w, P, Q);
  if (!options.running) restart(w);
  else w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  w.ledger.noteMissingItem(A, F, P);
  if (!options.deliveredFirst) {
    webChange(w, "RM", "move", F, Y);
    delivered(w, "RM", "move", F, Y);
  }
  if (options.movedAgain) {
    webChange(w, "RN", "move", F, Z);
    delivered(w, "RN", "move", F, Z);
  }
  w.ledger.recordReconcileStarted(A);
  const at = options.offeredAt ?? Y;
  // Another device's move frees the path, so the offer commits as a new file.
  webChange(w, "RO", "move", F, path("todo.md"));
  sendOffer(w, "O2", at, C2, true);
  commitsNew(w, "O2", at, C2, G);
  return w;
}

test("the queued save offered where a pulled move took the missing file's binding is explained", () => {
  const w = world();
  assert.deepEqual(clauses(w), []);
  assert.ok(inFamily(w, F, G));
});

for (const [name, options] of [
  ["the move was delivered before the user moved the file", { deliveredFirst: true }],
  ["a later delivery names another path", { movedAgain: true }],
  ["the device queued the user's move", { running: true }],
  ["the offer is at a path no delivery named", { offeredAt: Z }],
] as [string, Options][]) {
  test(`still reported: ${name}`, () => {
    assert.ok(clauses(world(options)).includes(REPORTED));
  });
}
