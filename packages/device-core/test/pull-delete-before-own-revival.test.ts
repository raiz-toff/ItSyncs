/**
 * FR-052, FR-119 (user-choices seed 1302): the user asked to download a missing file again, and a save of it that
 * still waited revived it, deleted meanwhile. The page then brings the older delete and the revival. The
 * device holds no content of the file, so the delete ended its binding, the revival was skipped as its own,
 * and the file the server has was gone here with no item.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult } from "@obsidockd/protocol";
import {
  A_MD,
  C2,
  entry,
  F1,
  hashOf,
  page,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const DELETED = entry({
  seq: 101,
  kind: "delete",
  revision: "D1",
  state: "deleted",
  path: A_MD,
  changes: [],
});
const REVIVED = entry({ seq: 102, kind: "revival", revision: "V1", path: A_MD, content: C2 });

function pulled(outcome: "revived" | "retry-later", entries = [DELETED, REVIVED]): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.evict(A_MD);
  const bound = rig.bindingOf(F1);
  assert.ok(bound !== undefined);
  rig.store.commit({
    putMissing: [{ fileId: F1, path: A_MD, holdId: null }],
    putBindings: [
      {
        ...bound,
        needsCurrent: true,
        lastAck: { revisionId: "R0" as never, seq: 50n as never },
        heldContentSeq: 0n as never,
      },
    ],
  });
  rig.crash();
  rig.respondTransfer = serveContents(new Map(), { revision: rev("V1"), path: A_MD, content: C2 });
  rig.boot();
  const [op] = rig.lastOps();
  assert.equal(op?.kind, "edit");
  const result: OperationResult =
    outcome === "revived"
      ? {
          operationId: op.operationId,
          outcome,
          revision: rev("V1"),
          contentHash: hashOf(C2),
          position: pos(102),
          file: F1,
          currentPath: A_MD,
        }
      : { operationId: op.operationId, outcome, reason: "busy" };
  rig.input({ kind: "response", response: pushResult(rig.counter(), [result], pos(102)) });
  if (rig.state.awaiting === null) rig.input({ kind: "timer", purpose: "periodic-pull" });
  const end = pos(100 + entries.length);
  rig.input({ kind: "response", response: page(rig.counter(), entries, { start: pos(100), end }) });
  return rig;
}

test("user-choices seed 1302: an older delete does not end the file the device revived", () => {
  const rig = pulled("revived");
  rig.answerPulls(pos(102));
  assert.notEqual(rig.bindingOf(F1), undefined);
  assert.equal(rig.read(A_MD), C2);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("near miss: a delete the device knows nothing newer than ends the missing file", () => {
  const rig = pulled("retry-later", [DELETED]);
  assert.equal(rig.read(A_MD), null);
  assert.deepEqual(rig.snapshot().missing, []);
});
