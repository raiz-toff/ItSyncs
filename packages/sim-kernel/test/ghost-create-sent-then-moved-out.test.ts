/**
 * FR-074 with FR-045 and decision H, in the ledger (seed 5383, device B). Device A keeps a local file
 * whose server file is deleted. The user changes it, A durably queues a create of it and sends it.
 * Before the server commits the create, the user saves the file again and moves it out of the synced
 * set, which is the user's delete of it. The create is the local file as A had queued it, the later
 * save is the new file's edit and the move out is its delete.
 *
 * Still reported: the file was moved before the create was queued or before it was sent, the move
 * stays in the synced set, a rule of
 * the device covered the path then, the content is the deleted file's own, and a second delete.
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
  sendEdit,
  userMove,
  webChange,
} from "./history-kit.js";
import { A, C1, C2, C3, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const OUT = path("archive/a.md");
const G = file("G");

type When = "before-queue" | "before-send" | "after-send";

interface Shape {
  readonly when?: When;
  readonly content?: ContentHash;
  readonly leaves?: boolean;
  /** A rule of the device covers the path when the user moves the file. */
  readonly ruled?: boolean;
}

function world({
  when = "after-send",
  content = C2,
  leaves = true,
  ruled = false,
}: Shape = {}): World {
  const w = new World();
  const away = (): void => {
    if (ruled) w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    userMove(w, P, OUT, leaves);
  };
  webChange(w, "RD", "delete", F, P);
  save(w, P, content, C1);
  read(w, P, content);
  if (when === "before-queue") away();
  queue(w, "OC", { path: P }, content);
  if (when === "before-send") away();
  sendCreate(w, "OC", P, content);
  if (when === "after-send") {
    save(w, P, C3, content);
    read(w, P, C3);
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OE"),
      contentHash: C3,
      target: { queued: op("OC") },
    });
    away();
  }
  commitsNew(w, "OC", P, content, G);
  return w;
}

function sendDelete(w: World, id: string): void {
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "delete" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: G,
    path: null,
    base: rev("R-OC"),
    contentHash: null,
  });
}

test("seed 5383: a create sent before the user moved the file out of the synced set is explained", () => {
  const w = world();
  assert.deepEqual(clauses(w), []);
  assert.ok(inFamily(w, F, G));
  sendEdit(w, "OE", G, C3);
  assert.deepEqual(clauses(w), [], "the save queued behind the create is the new file's edit");
  sendDelete(w, "OD");
  assert.deepEqual(clauses(w), [], "the move out is the new file's delete");
});

test("still reported: a second delete of the new file", () => {
  const w = world();
  sendDelete(w, "OD");
  sendDelete(w, "OD2");
  assert.deepEqual(clauses(w), ["G4:unrequested-delete"]);
});

test("still reported: the user moved the file out before the create was queued, or before it was sent", () => {
  assert.ok(clauses(world({ when: "before-queue" })).includes(REPORTED));
  assert.ok(clauses(world({ when: "before-send" })).includes(REPORTED));
});

test("still reported: the move after the send stays in the synced set (seed 2208 near miss)", () => {
  assert.ok(clauses(world({ leaves: false })).includes(REPORTED));
});

test("still reported: a rule of the device covered the path the user moved the file from", () => {
  assert.ok(clauses(world({ ruled: true })).includes(REPORTED));
});

test("still reported: the content is the deleted file's own", () => {
  assert.ok(clauses(world({ content: C1 })).includes(REPORTED));
});
