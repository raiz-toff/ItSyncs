/**
 * FR-143, FR-049 (user-choices seed 412): a pulled delete ended a missing file's item and left its binding a
 * tombstone. The page was put off, and a save of the file that still waited revived it. The device holds
 * nothing of the revived file: bound as held, it had no local file, no item, and nothing fetched it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult } from "@obsidockd/protocol";
import {
  A_MD,
  C2,
  C3,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const B_MD = path("notes/b.md");
const F2 = fileId("F2");

/** F1's save waits; with `gone` its file then vanished. A page deletes F1 and stops at another file. */
function deletedWhileSaveWaits(gone: boolean): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  if (gone) {
    rig.vault.evict(A_MD);
    rig.store.commit({ putMissing: [{ fileId: F1, path: A_MD, holdId: null }] });
  }
  rig.crash();
  rig.boot();
  const [sent] = rig.lastOps();
  assert.equal(sent?.kind, "edit");
  const later: OperationResult = {
    operationId: sent.operationId,
    outcome: "retry-later",
    reason: "busy",
  };
  rig.input({ kind: "response", response: pushResult(rig.counter(), [later], pos(102)) });
  rig.respondTransfer = () => null;
  const entries = [
    entry({ seq: 101, kind: "delete", revision: "D1", state: "deleted", path: A_MD, changes: [] }),
    entry({ seq: 102, kind: "create", file: F2, path: B_MD, content: C3, revision: "R102" }),
  ];
  const response = page(rig.counter(), entries, { start: pos(100), end: pos(102) });
  rig.input({ kind: "response", response });
  rig.input({ kind: "timer", purpose: "retry" });
  return rig;
}

/** The save is sent again and revives F1; pulls bring nothing more, and the revived file is served. */
function revive(rig: Rig, outcome: "revived" | "committed" = "revived"): void {
  rig.respondTransfer = serveContents(new Map([["R102", C3]]), {
    revision: rev("V1"),
    path: A_MD,
    content: C2,
  });
  for (let guard = 0; guard < 8 && rig.state.awaiting !== null; guard++) {
    if (rig.state.awaiting.kind === "pull") {
      rig.answerPulls(pos(103));
      continue;
    }
    const [op] = rig.lastOps();
    if (op?.kind !== "edit") return;
    const result: OperationResult = {
      operationId: op.operationId,
      outcome,
      revision: rev("V1"),
      contentHash: hashOf(C2),
      position: pos(103),
      file: F1,
      currentPath: A_MD,
    };
    rig.input({ kind: "response", response: pushResult(rig.counter(), [result], pos(103)) });
  }
}

test("user-choices seed 412: a missing file's save revives the file a pulled delete ended, and it is fetched", () => {
  const rig = deletedWhileSaveWaits(true);
  assert.equal(rig.bindingOf(F1)?.tombstone, true);
  revive(rig);
  assert.equal(rig.queue().length, 0);
  assert.equal(rig.read(A_MD), C2);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("near miss: a file whose local file stands is revived as held, and nothing is fetched", () => {
  const rig = deletedWhileSaveWaits(false);
  assert.notEqual(rig.bindingOf(F1)?.tombstone, true);
  let fetched = false;
  revive(rig);
  const serve = rig.respondTransfer;
  rig.respondTransfer = (request) => {
    fetched = true;
    return serve(request);
  };
  assert.equal(rig.read(A_MD), C2);
  assert.equal(rig.bindingOf(F1)?.lastAck?.revisionId, "V1");
  assert.equal(fetched, false);
});

test("near miss: a user's new file at the path of the revived one is not overwritten", () => {
  const rig = deletedWhileSaveWaits(true);
  rig.vault.userSave(A_MD, text("the user's new file"));
  revive(rig);
  assert.equal(rig.read(A_MD), "the user's new file");
  assert.equal(rig.lastOps()[0]?.kind, "create", "it is sent as a file of its own");
});
