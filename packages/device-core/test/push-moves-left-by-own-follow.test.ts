/**
 * FR-041, FR-026, FR-030 (seeds 2103, 3849): the user moves a file twice while its operations wait.
 * The device then moves the local file itself, to the path an acknowledgement named (`ackMovesFile`),
 * so the two moves no longer describe it: they keep the base they were recorded with and come back
 * stale, and the device follows the server. A newer base, from the conflict copy the file became or
 * from a refused move before them, would have the server carry them out, or refuse them at a path
 * the local file has left, and the file would stay bound away from both paths.
 *
 * Near misses: while the local file stands where the moves put it, they take the newer base
 * (seeds 778 and 4420).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type OperationId,
  type OperationResult,
  operationIdFromBytes,
  type QueueItem,
  type RevisionRef,
  toSafeCount,
  type VaultPath,
} from "@obsidockd/protocol";
import { resolveSuccessors } from "#src/queue/base-resolution.js";
import {
  binding,
  C1,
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

const SERVER_AT = path("daily/a.md");
const REFUSED = path("daily/c.md");
const NOW = path("archive/c.md");
const FOLLOWED = path("notes/a-R5.md");
const M2 = operationIdFromBytes(new Uint8Array(16).fill(2));
const M3 = operationIdFromBytes(new Uint8Array(16).fill(3));

function move(
  operationId: OperationId,
  position: number,
  base: RevisionRef,
  from: VaultPath,
  to: VaultPath,
): QueueItem {
  return {
    operationId,
    position: toSafeCount(position),
    kind: "move",
    status: "recorded",
    target: {
      kind: "members",
      members: [{ target: { kind: "file", file: F1 }, base, toPath: to, derivedFromPath: from }],
    },
    base,
    contentHash: null,
    contentSize: null,
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromHash: null,
    derivedFromPath: from,
    staleRounds: toSafeCount(0),
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
  };
}

/** The device holds F1 at revision R2 with its local file at `local`; the second move is refused. */
function refused(local: VaultPath): Rig {
  const rig = new Rig();
  rig.vault.seedFile(local, text(C1));
  rig.seed([binding({ fileId: F1, path: local, base: rev("R2"), baseHash: hashOf(C1) })]);
  rig.store.commit({
    putQueue: [move(M2, 0, rev("R2"), SERVER_AT, REFUSED), move(M3, 1, rev("R1"), REFUSED, NOW)],
  });
  rig.boot();
  rig.answerPulls(pos(100));
  assert.equal(rig.state.awaiting?.kind, "push");
  const outcome: OperationResult["outcome"] = "path-collision";
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [{ operationId: M2, outcome }], pos(100)),
  });
  return rig;
}

const baseOf = (items: readonly QueueItem[], id: OperationId): RevisionRef | null => {
  const item = items.find((q) => q.operationId === id);
  assert.ok(item !== undefined && item.target.kind === "members");
  return item.target.members[0]?.base ?? null;
};

test("seeds 2103, 3849: a move onward from a refused move keeps its base once the device moved the local file away", () => {
  const rig = refused(FOLLOWED);
  assert.deepEqual(baseOf(rig.queue(), M3), rev("R1"));
  assert.equal(rig.read(FOLLOWED), C1, "the local file stays where the device put it");
});

test("near miss (seed 4420): with the local file where the moves put it, the onward move takes the refused move's base", () => {
  assert.deepEqual(baseOf(refused(NOW).queue(), M3), rev("R2"));
});

const G1 = fileId("G1");
const COPY = path("notes/a (conflict).md");
const edit: QueueItem = { ...move(M2, 0, rev("R1"), SERVER_AT, SERVER_AT), kind: "edit" };
const toCopy = { file: G1, revision: rev("RG"), hash: hashOf("x"), path: COPY, from: F1 };
const chain = [
  { ...edit, target: { kind: "file" as const, file: F1 }, derivedFromPath: null },
  move(M3, 1, rev("R1"), REFUSED, NOW),
];

test("seeds 2103, 3849: a move that goes to the copy keeps its base when the moves no longer describe the local file", () => {
  const [changed] = resolveSuccessors(chain, chain[0] as QueueItem, toCopy, false);
  assert.ok(changed !== undefined && changed.target.kind === "members");
  assert.deepEqual(changed.target.members[0]?.target, { kind: "file", file: G1 });
  assert.deepEqual(baseOf([changed], M3), rev("R1"));
});

test("near miss (seed 778): otherwise it takes the copy's revision", () => {
  const [changed] = resolveSuccessors(chain, chain[0] as QueueItem, toCopy);
  assert.ok(changed !== undefined);
  assert.deepEqual(baseOf([changed], M3), rev("RG"));
});
