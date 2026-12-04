/**
 * An edit answered `revived` at another path while the user's delete of the file is queued behind it
 * (FR-041, FR-050, FR-030; seeds 105 and 39, found by the checker rule on duplicate uploads).
 *
 * The user deleted the file here, so no local file of it stands at its old path, and what stands
 * there is the new file the user saved since. The move the acknowledgement would plan takes no
 * file. While it waited, the new file's own conflict copy was taken for a second copy of a local
 * file that was already moving away: the user's file belonged to nothing, was read again as a new
 * file and sent as another create, one more server copy of content the server already held.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult } from "@obsidockd/protocol";
import {
  A_MD,
  C1,
  C2,
  C3,
  F1,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  text,
} from "./harness.js";

const COPY = fileId("K1");
const COPY_PATH = path("notes/a (conflict).md");
const REVIVED = path("notes/a (revived).md");

/** F1 edited to C2 and deleted, then a new file with C3 saved at its path, all still queued. */
function editedDeletedAndRefilled(last: string | null): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  if (last !== null) {
    rig.vault.userSave(A_MD, text(last));
    rig.deliverEvents();
  }
  return rig;
}

function result(op: { operationId: string; kind: string }): OperationResult {
  const operationId = op.operationId as never;
  if (op.kind === "edit") {
    return {
      operationId,
      outcome: "revived",
      revision: rev("RV"),
      contentHash: hashOf(C2),
      position: pos(101),
      file: F1,
      currentPath: REVIVED,
    };
  }
  if (op.kind === "create") {
    return {
      operationId,
      outcome: "conflict-copy",
      copy: { file: COPY, path: COPY_PATH, revision: rev("RC") },
      contentHash: hashOf(C3),
      position: pos(102),
      file: fileId("F9"),
    };
  }
  return { operationId, outcome: "retry-later" };
}

/** Answers pushes and pulls until the edit and the create have their results. */
function settle(rig: Rig): void {
  for (let round = 0; round < 8; round += 1) {
    if (rig.state.awaiting?.kind === "push") {
      rig.input({
        kind: "response",
        response: pushResult(rig.counter(), rig.lastOps().map(result), pos(102)),
      });
    } else if (rig.state.awaiting?.kind === "pull") rig.answerPulls(pos(102));
    else rig.input({ kind: "timer", purpose: "retry" });
    if (!rig.queue().some((q) => q.kind === "edit" || q.kind === "create")) return;
  }
}

test("a revived file the user has deleted since moves no local file, and the new file at its path becomes its own conflict copy", () => {
  const rig = editedDeletedAndRefilled(C3);
  settle(rig);
  assert.equal(rig.bindingOf(F1)?.pending ?? null, null);
  assert.equal(rig.read(REVIVED), null);
  assert.equal(rig.read(COPY_PATH), C3, "the user's new file is the copy");
  assert.equal(rig.bindingOf(COPY)?.needsCurrent, false);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["delete"],
    "nothing is sent a second time",
  );
});

test("a file saved again with the revived bytes is not moved as the deleted one", () => {
  const rig = editedDeletedAndRefilled(C2);
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined);
  rig.input({ kind: "timer", purpose: "retry" });
  for (let round = 0; round < 4 && rig.state.awaiting?.kind === "pull"; round += 1)
    rig.answerPulls(pos(100));
  assert.equal(rig.state.awaiting?.kind, "push");
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      rig
        .lastOps()
        .map((op) =>
          op.operationId === edit.operationId
            ? result(op)
            : { operationId: op.operationId, outcome: "retry-later" },
        ),
      pos(102),
    ),
  });
  assert.equal(rig.read(A_MD), C2, "the user's new file stays where the user saved it");
  assert.equal(rig.read(REVIVED), null);
});

test("near miss: a revived file that was not deleted follows the acknowledgement (FR-041)", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  settle(rig);
  assert.equal(rig.read(REVIVED), C2);
  assert.equal(rig.bindingOf(F1)?.path, REVIVED);
  assert.notEqual(C1, C2);
});
