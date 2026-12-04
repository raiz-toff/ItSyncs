/**
 * FR-144, FR-119 (seed 2483, device C): a member of a waiting group is changed at its own path with
 * no event the device could act on (the device was down, or the rules excluded the folder at the
 * time). Nothing is in flight there, so the scan records the change as for any bound file. Left to
 * the group's retry, which records nothing, the save was never sent and the group waited for ever.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { binding, C1, C2, C3, fileId, hashOf, path, Rig, rev, seq, text } from "./harness.js";

const X = fileId("X");
const FROM = path("a/1.md");
const TO = path("n/x.md");

/** X, bound at a/1.md, waits in a group to move to n/x.md, where a file of the user's stands. */
function waitingRig(local: string | null, target = C3): Rig {
  const rig = new Rig();
  const to = {
    base: rev("MX"),
    baseHash: hashOf(C1),
    heldContentSeq: seq(101),
    appliedSeq: seq(101),
    path: TO,
    canonicalKey: TO as never,
  };
  rig.seed([binding({ fileId: X, path: FROM, appliedSeq: seq(101), pending: to })]);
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
  if (local !== null) rig.vault.seedFile(FROM, text(local));
  rig.vault.seedFile(TO, text(target));
  rig.ready();
  for (let guard = 0; guard < 20 && rig.open !== null; guard++) rig.run();
  return rig;
}

const edits = (rig: Rig): (readonly [string, unknown, unknown])[] =>
  rig.queue().map((q) => [q.kind, q.target, q.contentHash] as const);

test("FR-144 (seed 2483): the startup scan records a change of a waiting member made while the device was down", () => {
  const rig = waitingRig(C2);
  assert.deepEqual(
    edits(rig).filter(([kind]) => kind === "edit"),
    [["edit", { kind: "file", file: X }, hashOf(C2)]],
  );
  assert.equal(rig.read(FROM as VaultPath), C2);
  assert.equal(rig.read(TO), C3, "the file at the target is untouched");
});

test("near miss: an unchanged waiting member records nothing, and the group goes on waiting", () => {
  const rig = waitingRig(C1);
  assert.deepEqual(
    edits(rig).filter(([kind]) => kind === "edit"),
    [],
  );
  assert.equal(rig.snapshot().intents.filter((i) => i.waiting).length, 1);
});

test("FR-033: the retry records the user's file at a waiting member's target that no event told of, once", () => {
  const rig = waitingRig(C1);
  const recorded = [["create", { kind: "path", path: TO }, hashOf(C3)]];
  assert.deepEqual(edits(rig), recorded);
  rig.step({ kind: "timer", purpose: "retry" });
  rig.run();
  assert.deepEqual(edits(rig), recorded, "nothing is recorded twice");
  assert.equal(rig.read(TO), C3);
});

test("near miss: a file at the target holding exactly the member's content completes the move, unrecorded", () => {
  const rig = waitingRig(C1, C1);
  assert.deepEqual(edits(rig), []);
  assert.equal(rig.read(FROM as VaultPath), null);
  assert.equal(rig.bindingOf(X)?.path, TO);
});

test("near miss: a waiting member found absent leaves its group by the retry's rule, once", () => {
  const rig = waitingRig(null);
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.path]),
    [[X, FROM]],
  );
  assert.deepEqual(rig.snapshot().intents, []);
});
