/**
 * FR-136, FR-144 (seed 3138, device B): the file of a queued create stands at the path a waiting
 * group is to move a member to, and the user saves it while the device is down. Nothing is in
 * flight there, so the startup scan records the save as for any file the device knows. Left to the
 * group's retry, which records nothing for a path the device knows, the save was never sent.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { binding, C1, C2, C3, fileId, hashOf, path, Rig, rev, seq, text } from "./harness.js";

const X = fileId("X");
const Y = fileId("Y");
const FROM = path("a/1.md");
const TO = path("n/x.md");
const NEWER = "saved while down";

/** X waits in a group to move to n/x.md, where the user's file stands. Y, if any, is bound there. */
function waitingRig(bound: boolean): Rig {
  const rig = new Rig();
  const to = {
    base: rev("MX"),
    baseHash: hashOf(C1),
    heldContentSeq: seq(101),
    appliedSeq: seq(101),
    path: TO,
    canonicalKey: TO as never,
  };
  const y = { fileId: Y, path: TO, base: rev("Y1"), baseHash: hashOf(C3), appliedSeq: seq(100) };
  rig.seed([
    binding({ fileId: X, path: FROM, appliedSeq: seq(101), pending: to }),
    ...(bound ? [binding({ ...y, heldContentSeq: seq(100) })] : []),
  ]);
  const step = {
    fileId: X,
    fromPath: FROM,
    toPath: TO,
    temporaryPath: null,
    expectedSource: hashOf(C1),
    expectedTarget: "absent" as const,
    memberIndex: 0,
    state: "pending" as const,
  };
  rig.store.commit({
    putIntents: [
      {
        intentId: 1 as never,
        action: "group-move",
        started: false,
        awaitingCopy: false,
        waiting: true,
        steps: [step],
        nextStep: 0 as never,
        path: FROM,
        toPath: TO,
        contentHash: null,
        expectedSource: hashOf(C1),
        expectedTarget: "absent",
      } as never,
    ],
  });
  rig.vault.seedFile(FROM, text(C1));
  return rig;
}

const run = (rig: Rig): void => {
  rig.ready();
  for (let guard = 0; guard < 20 && rig.open !== null; guard++) rig.run();
};

/** The user changes the path while the device is down: no event reaches it. */
function whileDown(rig: Rig, change: () => void): void {
  rig.crash();
  change();
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
}

const recorded = (rig: Rig): (readonly [string, string, unknown])[] =>
  rig.queue().map((q) => [q.kind, q.target?.kind ?? "", q.contentHash] as const);

/** The create of the user's file at the target is queued (FR-033), and the group goes on waiting. */
function withCreate(): Rig {
  const rig = waitingRig(false);
  rig.vault.seedFile(TO, text(C3));
  run(rig);
  assert.deepEqual(recorded(rig), [["create", "path", hashOf(C3)]]);
  return rig;
}

test("FR-136 (seed 3138): a save over a queued create's file at a waiting member's target, made while down, is recorded", () => {
  const rig = withCreate();
  whileDown(rig, () => rig.vault.userSave(TO, text(NEWER)));
  assert.deepEqual(recorded(rig), [
    ["create", "path", hashOf(C3)],
    ["edit", "queued", hashOf(NEWER)],
  ]);
  assert.equal(rig.read(TO as VaultPath), NEWER);
  assert.equal(rig.read(FROM), C1, "the member did not move");
});

test("the same for another file bound at the target", () => {
  const rig = waitingRig(true);
  rig.vault.seedFile(TO, text(NEWER));
  run(rig);
  assert.deepEqual(recorded(rig), [["edit", "file", hashOf(NEWER)]]);
  assert.equal(rig.read(TO), NEWER);
});

test("near miss: an unchanged file at the target records nothing more", () => {
  const rig = withCreate();
  whileDown(rig, () => undefined);
  assert.deepEqual(recorded(rig), [["create", "path", hashOf(C3)]]);
  assert.equal(rig.snapshot().intents.filter((i) => i.waiting).length, 1);
});

test("likewise, a queued create whose file left the target while down is marked absent and never deleted", () => {
  const rig = withCreate();
  whileDown(rig, () => rig.vault.evict(TO));
  const items = rig.queue();
  assert.deepEqual(
    items.map((q) => [q.kind, q.foundAbsent]),
    [["create", true]],
  );
});

test("near miss: an unchanged other file at the target records nothing", () => {
  const rig = waitingRig(true);
  rig.vault.seedFile(TO, text(C3));
  run(rig);
  assert.deepEqual(recorded(rig), []);
  assert.equal(rig.read(TO), C3);
});

test("near miss: a new file at the target that nothing names is still the retry's, recorded once", () => {
  const rig = waitingRig(false);
  rig.vault.seedFile(TO, text(C2));
  run(rig);
  assert.deepEqual(recorded(rig), [["create", "path", hashOf(C2)]]);
});
