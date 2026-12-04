/**
 * FR-026, FR-044 (seed 4420): the user moves a file three times while its operations wait. The first
 * move is acknowledged, so the second takes its revision as base; the third starts at the second's
 * target, which no revision names, and keeps the base it had. The second move is then refused. Sent
 * with the old base, the third is answered as if another device had moved the file, though only this
 * device did, and the user's move is lost. It takes the refused move's base instead.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Binding,
  type OperationResult,
  operationIdFromBytes,
  type QueueItem,
  type RevisionRef,
  type VaultPath,
} from "@obsidockd/protocol";
import { binding, C1, F1, hashOf, path, pos, pushResult, Rig, rev, seq, text } from "./harness.js";

const SERVER_AT = path("daily/a.md");
const REFUSED = path("daily/c.md");
const NOW = path("archive/c.md");
const ELSEWHERE = path("other/c.md");
const M2 = operationIdFromBytes(new Uint8Array(16).fill(2));
const M3 = operationIdFromBytes(new Uint8Array(16).fill(3));

function move(
  operationId: typeof M2,
  position: number,
  base: RevisionRef,
  from: VaultPath,
  to: VaultPath,
): QueueItem {
  return {
    operationId,
    position: position as never,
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
    staleRounds: 0 as never,
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
  };
}

/** The device holds F1 at `held`; its second move has base R2, its third the older R1. */
function answered(
  outcome: OperationResult["outcome"],
  held = rev("R2"),
  third = move(M3, 1, rev("R1"), REFUSED, NOW),
  lastAck: Binding["lastAck"] = null,
): Rig {
  const rig = new Rig();
  rig.vault.seedFile(NOW, text(C1));
  rig.seed([binding({ fileId: F1, path: NOW, base: held, baseHash: hashOf(C1), lastAck })]);
  rig.store.commit({ putQueue: [move(M2, 0, rev("R2"), SERVER_AT, REFUSED), third] });
  rig.boot();
  rig.answerPulls(pos(100));
  assert.equal(rig.state.awaiting?.kind, "push");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [{ operationId: M2, outcome }], pos(100)),
  });
  return rig;
}

const baseOfThird = (rig: Rig): RevisionRef | null => {
  const item = rig.queue().find((q) => q.operationId === M3);
  assert.ok(item !== undefined && item.target.kind === "members");
  return item.target.members[0]?.base ?? null;
};

test("seed 4420: a move onward from a refused move's target takes the refused move's base", () => {
  const rig = answered("path-collision");
  assert.deepEqual(baseOfThird(rig), rev("R2"));
  assert.equal(rig.read(NOW), C1, "the local file stays where the user put it");
});

test("seed 4420 near miss: a move from another path keeps its own base", () => {
  const rig = answered("path-collision", rev("R2"), move(M3, 1, rev("R1"), ELSEWHERE, NOW));
  assert.deepEqual(baseOfThird(rig), rev("R1"));
});

test("seed 4420 near miss: a refused move whose base is not the revision the device holds passes none on", () => {
  assert.deepEqual(baseOfThird(answered("path-collision", rev("R9"))), rev("R1"));
});

test("seed 4420 near miss: after move-stale another device moved the file, so the base stays", () => {
  assert.deepEqual(baseOfThird(answered("move-stale")), rev("R1"));
});

/** The refused move's base is the device's own move's revision, which the binding kept off its base. */
const ownMove = { revisionId: rev("R2").revision, seq: seq(90) };

test("seed 1731: so does one whose refused move named the device's own acknowledged move", () => {
  const rig = answered("path-collision", rev("R0"), undefined, ownMove);
  assert.deepEqual(baseOfThird(rig), rev("R2"));
});

test("seed 1731 near miss: after move-stale it does not, nor does a move from another path", () => {
  assert.deepEqual(baseOfThird(answered("move-stale", rev("R0"), undefined, ownMove)), rev("R1"));
  const elsewhere = move(M3, 1, rev("R1"), ELSEWHERE, NOW);
  assert.deepEqual(
    baseOfThird(answered("path-collision", rev("R0"), elsewhere, ownMove)),
    rev("R1"),
  );
});

test("seed 1731 near miss: a later own acknowledgement than the refused move's base passes none on", () => {
  const later = { revisionId: rev("R3").revision, seq: seq(95) };
  assert.deepEqual(baseOfThird(answered("path-collision", rev("R0"), undefined, later)), rev("R1"));
});
