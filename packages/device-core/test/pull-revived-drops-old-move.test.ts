/**
 * BT with decision AV (user-choices seed 539): the user's rename of F1 waits unsent, and a page deletes F1 and
 * brings it back. The delete took the file the user renamed. The waiting move kept the new file from the
 * paths the server gave it, and was sent as a move of a file the user had not moved.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresentedEntry } from "@obsidockd/protocol";
import {
  A_MD,
  C2,
  C3,
  entry,
  F1,
  page,
  path,
  pos,
  pushResult,
  Rig,
  serveContents,
  text,
} from "./harness.js";

const X = path("archive/x.md");
const NEW = path("notes/new.md");
const ON = path("daily/on.md");

/** F1's rename to X waits behind an outstanding push; the page that follows has `entries`. */
function pulled(entries: PresentedEntry[], save = false): Rig {
  const rig = Rig.synced().ready();
  rig.respondTransfer = serveContents(new Map([["V1", C2]]));
  rig.vault.userSave(NEW, text(C3));
  rig.deliverEvents();
  assert.equal(rig.state.awaiting?.kind, "push");
  rig.vault.userRename(A_MD, X);
  rig.deliverEvents();
  if (save) {
    rig.vault.userSave(X, text("edited"));
    rig.deliverEvents();
  }
  const results = rig
    .lastOps()
    .map(({ operationId }) => ({ operationId, outcome: "retry-later" as const, reason: "busy" }));
  const end = pos(100 + entries.length);
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, end) });
  assert.equal(rig.state.awaiting?.kind, "pull");
  const response = page(rig.counter(), entries, { start: pos(100), end });
  rig.input({ kind: "response", response });
  return rig;
}

const DELETED = entry({
  seq: 101,
  kind: "delete",
  revision: "D1",
  state: "deleted",
  path: A_MD,
  changes: [],
});
const REVIVED = entry({ seq: 102, kind: "revival", revision: "V1", path: A_MD, content: C2 });
const MOVED_ON = entry({
  seq: 103,
  kind: "move",
  revision: "V2",
  path: ON,
  content: C2,
  changes: ["path"],
});

const moves = (rig: Rig) => rig.queue().filter((q) => q.kind === "move");

test("user-choices seed 539: the move of the deleted file ends, and the revived one follows the server", () => {
  const rig = pulled([DELETED, REVIVED, MOVED_ON]);
  assert.deepEqual([rig.read(X), rig.read(A_MD), rig.read(ON)], [null, null, C2]);
  assert.equal(rig.bindingOf(F1)?.path, ON);
  assert.equal(moves(rig).length, 0);
});

test("near miss: with no delete the user's move stays, and the server's is not followed", () => {
  const rig = pulled([
    entry({ seq: 101, kind: "move", revision: "V2", path: ON, changes: ["path"] }),
  ]);
  assert.equal(rig.bindingOf(F1)?.path, X);
  assert.equal(moves(rig).length, 1);
});

test("near miss: a save in the renamed file keeps it through the delete, with its move", () => {
  const rig = pulled([DELETED, REVIVED], true);
  assert.equal(rig.read(X), "edited");
  assert.equal(moves(rig).length, 1);
});
