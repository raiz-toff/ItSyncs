/**
 * FR-074 with FR-020, in the ledger (seed 2208, device C). Device A keeps a local file whose server
 * file is deleted. The user changes it, A durably queues a create of it and sends it, and crashes.
 * While A is down the user moves the file on, a move A never takes in. The server commits the create:
 * it is the local file as A had queued it, and what the user had saved there before the move is the
 * new server file's work. The moved file is a new one (decision F).
 *
 * Still reported: the user moved the file while A ran, the content is unchanged (it would bring the
 * deleted file back), and an edit of the new file carrying a save made after the move.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import {
  clauses,
  commitsNew,
  crash,
  inFamily,
  queue,
  REPORTED,
  read,
  restart,
  save,
  sendCreate,
  sendEdit,
  userMove,
  webChange,
} from "./history-kit.js";
import { A, C1, C2, C3, C4, F, file, op, P, path, World } from "./invariant-fixtures.js";

const Q = path("archive/b.md");
const G = file("G");

function world(when: "down" | "up", content: ContentHash = C2): World {
  const w = new World();
  webChange(w, "RD", "delete", F, P);
  save(w, P, content, C1);
  read(w, P, content);
  queue(w, "OC", { path: P }, content);
  save(w, P, C3, content);
  read(w, P, C3);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C3,
    target: { queued: op("OC") },
  });
  sendCreate(w, "OC", P, content);
  if (when === "down") crash(w);
  userMove(w, P, Q);
  if (when === "down") {
    save(w, Q, C4, C3);
    restart(w);
  }
  commitsNew(w, "OC", P, content, G);
  return w;
}

test("seed 2208: the create is explained, and the save queued behind it is the new file's edit", () => {
  const w = world("down");
  assert.deepEqual(clauses(w), []);
  assert.ok(inFamily(w, F, G));
  assert.notEqual(w.ledger.identity.occupant(A, Q)?.logical, w.ledger.identity.linkOf(G));
  sendEdit(w, "OE", G, C3);
  assert.deepEqual(clauses(w), []);
});

test("still reported: a save made after the move, sent as the new file's edit", () => {
  const w = world("down");
  read(w, Q, C4);
  sendEdit(w, "OX", G, C4);
  assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
});

test("still reported: the content is the deleted file's own", () => {
  assert.ok(clauses(world("down", C1)).includes(REPORTED));
});

test("still reported: the user moved the file while the device ran", () => {
  assert.ok(clauses(world("up")).includes(REPORTED));
});
