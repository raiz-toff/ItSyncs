/**
 * Decision AX (2026-11-27), seed 102 at 155 actions: a folder-move group fails while the user's own
 * file stands at a member's target but is not yet bound, so it waits. The user's file is then
 * recorded and its move refused (a path collision), and it is bound at that target. The retry must
 * release the member under rule 2a, as `groupFailure` does when it sees the file bound at once;
 * otherwise the group waits for ever and the device never settles.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Binding, VaultPath } from "@obsidockd/protocol";
import { binding, C1, C3, fileId, hashOf, path, Rig, rev, seq, text } from "./harness.js";

const X = fileId("X");
const Y = fileId("Y");
const W = fileId("W");
const A1 = path("a/1.md");
const B1 = path("a/2.md");
const N_X = path("n/x.md");
const N_Y = path("n/y.md");

function pending(to: VaultPath) {
  return {
    base: rev("MX"),
    baseHash: hashOf(C1),
    heldContentSeq: seq(101),
    appliedSeq: seq(101),
    path: to,
    canonicalKey: to as never,
  };
}

function member(file: typeof X, from: VaultPath, to: VaultPath): Binding {
  return binding({ fileId: file, path: from, appliedSeq: seq(101), pending: pending(to) });
}

function waitingStep(file: typeof X, from: VaultPath, to: VaultPath, index: number) {
  return {
    fileId: file,
    fromPath: from,
    toPath: to,
    temporaryPath: null,
    expectedSource: hashOf(C1),
    expectedTarget: "absent" as const,
    memberIndex: index,
    state: "pending" as const,
  };
}

function waitingRig(members: [typeof X, VaultPath, VaultPath][]): Rig {
  const rig = new Rig();
  rig.seed(members.map(([f, from, to]) => member(f, from, to)));
  rig.store.commit({
    putIntents: [
      {
        intentId: 1 as never,
        action: "group-move",
        started: false,
        awaitingCopy: false,
        waiting: true,
        steps: members.map(([f, from, to], i) => waitingStep(f, from, to, i)),
      } as never,
    ],
  });
  return rig;
}

function quiet(rig: Rig): void {
  for (let guard = 0; guard < 200; guard++) {
    if (rig.run() === null) {
      rig.deliverEvents();
      if (rig.open === null) return;
    }
  }
}

const waiting = (rig: Rig) => rig.snapshot().intents.filter((i) => i.waiting);

test("decision AX, seed 102: a member whose target the user's file takes after the group waited leaves the group on the retry", () => {
  const rig = waitingRig([[X, A1, N_X]]);
  rig.vault.seedFile(A1, text(C1));
  rig.vault.seedFile(N_X, text(C3));
  rig.ready();
  quiet(rig);
  assert.equal(waiting(rig).length, 1, "the file at the target is not bound yet: the group waits");
  // The user's file is recorded and bound at the target (its own move is refused elsewhere).
  rig.store.commit({
    putBindings: [binding({ fileId: W, path: N_X, base: rev("RW"), baseHash: hashOf(C3) })],
  });
  rig.crash();
  rig.boot();
  quiet(rig);
  assert.equal(waiting(rig).length, 0, "the member left the group");
  assert.equal(rig.bindingOf(X)?.needsCurrent, true);
  assert.ok(rig.snapshot().blocked.some((i) => i.fileId === X && i.targetPath === N_X));
  assert.equal(rig.read(N_X), C3, "the user's file is untouched");
  assert.equal(rig.read(A1), C1);
});

// Near miss: a sibling member of the group vacates the target, so the member stays in the group.
test("decision AX near miss: a member whose target a sibling member vacates stays in the group", () => {
  const rig = waitingRig([
    [X, A1, B1],
    [Y, B1, A1],
  ]);
  rig.vault.seedFile(A1, text(C1));
  rig.vault.seedFile(B1, text(C1));
  rig.ready();
  quiet(rig);
  // Neither member is released as occupied by another file: nothing is blocked.
  assert.deepEqual(rig.snapshot().blocked, []);
});

// Near miss: the target holds local content that is no other binding (unknown to the device). The
// group keeps waiting for the next pull or retry, as before, and records nothing.
test("decision AX near miss: a target holding a file that is no binding keeps the group waiting", () => {
  const rig = waitingRig([[X, A1, N_X]]);
  rig.vault.seedFile(A1, text(C1));
  rig.vault.seedFile(N_X, text(C3));
  rig.ready();
  quiet(rig);
  rig.step({ kind: "timer", purpose: "retry" });
  quiet(rig);
  assert.equal(waiting(rig).length, 1);
  assert.deepEqual(rig.snapshot().blocked, []);
  assert.equal(rig.bindingOf(X)?.pending?.path, N_X);
  void N_Y;
});
