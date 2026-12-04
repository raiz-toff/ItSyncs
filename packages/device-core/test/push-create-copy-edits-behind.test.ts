/**
 * Seeds 812, 951, 383 (INV-1 `device:local-absent`): two creates of one local file are both copied,
 * and the second copy is bound where the server holds it with no local file (Table O, FR-030). An
 * edit queued behind that create is acknowledged afterwards. The acknowledgement must not make the
 * binding say the content is held: the copy stays to be fetched, and is written.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationId, QueueItem, VaultPath } from "@obsidockd/protocol";
import {
  C2,
  C3,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const INBOX = path("inbox.md");
const N1 = fileId("N1");
const G1 = fileId("G1");
const G2 = fileId("G2");
const COPY1 = path("inbox-RC1.md");
const COPY2 = path("inbox-RC2.md");
const B_ID = "BBBBBBBBBBBBBBBBBBBBBB";
const E_ID = "EEEEEEEEEEEEEEEEEEEEEE";

function item(id: string, position: number, fields: Partial<QueueItem>): QueueItem {
  return {
    operationId: id as OperationId,
    position: position as never,
    kind: "create",
    status: "recorded",
    target: { kind: "path", path: INBOX as VaultPath },
    base: null,
    contentHash: hashOf(C2),
    contentSize: text(C2).length as never,
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromHash: null,
    derivedFromPath: null,
    staleRounds: 0 as never,
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
    ...fields,
  };
}

/** Two creates of inbox.md, both copied; the second copy is bound at its own path. */
function doubleCopy(withEdit: boolean): { rig: Rig; ops: ReturnType<Rig["lastOps"]> } {
  const rig = new Rig();
  rig.seed();
  rig.store.stage(hashOf(C2), text(C2));
  rig.store.stage(hashOf(C3), text(C3));
  const queue = [
    item("AAAAAAAAAAAAAAAAAAAAAA", 0, {}),
    item(B_ID, 1, {}),
    ...(withEdit
      ? [
          item(E_ID, 2, {
            kind: "edit",
            derivedFromHash: hashOf(C2),
            target: { kind: "queued", operationId: B_ID as OperationId },
            contentHash: hashOf(C3),
            contentSize: text(C3).length as never,
          }),
        ]
      : []),
  ];
  rig.store.commit({ putQueue: queue });
  rig.vault.seedFile(INBOX, text(C2));
  rig.respondTransfer = serveContents(
    new Map([
      ["RC2", C2],
      ["RE", C3],
    ]),
    {
      revision: rev("RC2"),
      path: COPY2,
      content: C2,
    },
  );
  rig.boot();
  rig.answerPulls();
  const ops = rig.lastOps();
  const copyOf = (op: (typeof ops)[number], file: typeof G1, at: VaultPath, r: string) => ({
    operationId: op.operationId,
    outcome: "conflict-copy" as const,
    copy: { file, path: at, revision: rev(r) },
    contentHash: hashOf(C2),
    position: pos(101),
    file: N1,
  });
  rig.input(
    {
      kind: "response",
      response: pushResult(
        rig.counter(),
        [copyOf(ops[0] as never, G1, COPY1, "RC1"), copyOf(ops[1] as never, G2, COPY2, "RC2")],
        pos(102),
      ),
    },
    (effect) => effect.kind === "transfer",
  );
  return { rig, ops };
}

test("Table O, INV-1: the second copy of two creates holds no content and has no acknowledgement of its own", () => {
  const { rig } = doubleCopy(false);
  const copy = rig.bindingOf(G2);
  assert.equal(copy?.path, COPY2);
  assert.equal(copy?.needsCurrent, true);
  assert.equal(copy?.heldContentSeq, 0n, "no local file holds the copy");
  assert.equal(copy?.lastAck, null);
});

test("FR-030, INV-1, seeds 812, 951, 383: the acknowledgement of an edit queued behind the second copy leaves the copy to be fetched", () => {
  const { rig } = doubleCopy(true);
  assert.equal(rig.bindingOf(G2)?.needsCurrent, true);
  // The edit behind the create is sent to the copy file and acknowledged before the fetch.
  rig.run((effect) => effect.kind === "transfer");
  for (let round = 0; round < 4 && rig.state.awaiting?.kind !== "push"; round++) {
    rig.answerPulls();
    rig.run((effect) => effect.kind === "transfer");
  }
  assert.equal(rig.state.awaiting?.kind, "push", "the edit is sent");
  for (let round = 0; round < 6 && rig.state.awaiting?.kind === "push"; round++) {
    const results = rig.lastOps().map((op) => ({
      operationId: op.operationId,
      outcome: "committed" as const,
      revision: rev(`RE${round}`),
      position: pos(102 + round),
      file: G2,
      currentPath: COPY2,
      contentHash: "content" in op ? op.content.hash : hashOf(C3),
    }));
    rig.input(
      { kind: "response", response: pushResult(rig.counter(), results, pos(102 + round)) },
      (effect) => effect.kind === "transfer",
    );
    rig.run((effect) => effect.kind === "transfer");
    rig.answerPulls();
  }
  rig.run();
  rig.answerPulls();
  assert.equal(rig.bindingOf(G2)?.path, COPY2);
  assert.notEqual(rig.read(COPY2), null, "the copy has a local file");
  assert.deepEqual(rig.snapshot().missing, [], "nothing is missing");
});

// Near miss: the first copy is adopted with its local file, so it stays held.
test("FR-030: a copy adopted with its local file stays held", () => {
  const { rig } = doubleCopy(false);
  const copy = rig.bindingOf(G1);
  assert.equal(copy?.path, COPY1);
  assert.equal(copy?.needsCurrent, false);
  assert.equal(copy?.heldContentSeq, 101n);
  assert.notEqual(copy?.lastAck, null);
});
