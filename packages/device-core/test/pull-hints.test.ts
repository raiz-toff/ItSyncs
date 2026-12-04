/** Change hints (T107: FR-103). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hint } from "@obsidockd/protocol";
import { A_MD, C2, E2, Rig, text } from "./harness.js";

const hint = (head: bigint, epoch = E2): { kind: "hint"; hint: Hint } => ({
  kind: "hint",
  hint: { kind: "hint", vault: "vault-1", epoch, head: head as never },
});

test("FR-103: a hint marks a pull as due and changes no file, queue, cursor or epoch", () => {
  const rig = Rig.synced().ready();
  const before = rig.snapshot();
  const commits = rig.emitted.filter((e) => e.kind === "device-commit").length;
  const [first] = rig.step(hint(500n));
  assert.equal(first?.kind, "device-commit", "the pull's counter, committed before the send");
  assert.deepEqual(rig.snapshot(), before, "nothing changed before that commit");
  rig.run();
  assert.equal(rig.lastSent().kind, "pull");
  const after = rig.snapshot();
  assert.deepEqual(
    after.state.epoch,
    before.state.epoch,
    "a hint under another epoch changes no epoch",
  );
  assert.deepEqual(after.state.cursor, before.state.cursor);
  assert.deepEqual(after.queue, before.queue);
  assert.equal(rig.read(A_MD), "content one");
  // The only commit is the pull's own counter.
  assert.equal(rig.emitted.filter((e) => e.kind === "device-commit").length, commits + 1);
});

test("FR-103, FR-122: a hint during an outstanding request waits for it, and duplicates add nothing", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.equal(rig.lastSent().kind, "push");
  const sent = rig.sent.length;
  rig.input(hint(101n));
  rig.input(hint(101n));
  rig.input(hint(99n));
  assert.equal(rig.sent.length, sent, "no request is sent while one is outstanding");
  assert.equal(rig.queue().length, 1);
});

test("FR-103: losing every hint only delays a pull; the periodic timer still pulls", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  assert.equal(rig.sent.filter((r) => r.kind === "pull").length, 2);
});
