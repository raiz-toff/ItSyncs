/**
 * FR-074 with FR-020, in the ledger (seed 1639, device C). Device A keeps a local file whose server
 * file is deleted. The user changes it and A durably queues a create of it at its path. Before A
 * sends the create, the user moves the file on, a move A takes in while it runs. The create still
 * carries the path it was queued at, and the server commits it as a new file there: it is the
 * local file as A had queued it, and the file the user moved on continues as the new file.
 *
 * Still reported: the user moved the file before the create was queued, the user moved it after
 * the create was sent (seed 2208's near miss), and the content is the deleted file's own.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import {
  clauses,
  commitsNew,
  inFamily,
  queue,
  REPORTED,
  read,
  save,
  sendCreate,
  userMove,
  webChange,
} from "./history-kit.js";
import { A, C1, C2, F, file, P, path, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const G = file("G");

type When = "before-send" | "before-queue" | "after-send";

function world(when: When, content: ContentHash = C2): World {
  const w = new World();
  webChange(w, "RD", "delete", F, P);
  save(w, P, content, C1);
  read(w, P, content);
  if (when === "before-queue") userMove(w, P, Q);
  queue(w, "OC", { path: P }, content);
  if (when === "before-send") userMove(w, P, Q);
  sendCreate(w, "OC", P, content);
  if (when === "after-send") userMove(w, P, Q);
  commitsNew(w, "OC", P, content, G);
  return w;
}

test("seed 1639: a create queued at the path, sent after the user moved the file on, is explained", () => {
  const w = world("before-send");
  assert.deepEqual(clauses(w), []);
  assert.ok(inFamily(w, F, G));
  assert.equal(w.ledger.identity.occupant(A, Q)?.logical, w.ledger.identity.linkOf(G));
});

test("still reported: the user moved the file before the create was queued", () => {
  assert.ok(clauses(world("before-queue")).includes(REPORTED));
});

test("still reported: the user moved the file after the create was sent", () => {
  assert.ok(clauses(world("after-send")).includes(REPORTED));
});

test("still reported: the content is the deleted file's own", () => {
  assert.ok(clauses(world("before-send", C1)).includes(REPORTED));
});
