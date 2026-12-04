/** Pull triggers (T106: FR-057). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceEffect } from "#src/effects.js";
import { PULL_INTERVAL_MS } from "#src/settings.js";
import { A_MD, C2, F1, hashOf, page, pos, pushResult, Rig, rev, text } from "./harness.js";

const pulls = (rig: Rig): number => rig.sent.filter((r) => r.kind === "pull").length;

test("SP-060: a pull on start, on regained network, on return to the app, after a push, and on the timer", () => {
  const rig = Rig.synced();
  rig.boot();
  assert.equal(pulls(rig), 1, "on start");
  rig.input({ kind: "response", response: page(rig.counter(), []) });
  rig.input({ kind: "app-state", state: "network-regained" });
  assert.equal(pulls(rig), 2, "on regained network");
  rig.answerPulls();
  rig.input({ kind: "app-state", state: "returned-to-app" });
  assert.equal(pulls(rig), 3, "immediately on return to the app");
  rig.answerPulls();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [op] = rig.lastOps();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: op?.operationId as never,
        outcome: "committed",
        revision: rev("R2"),
        contentHash: hashOf(C2),
        position: pos(101),
        file: F1,
        currentPath: A_MD,
      },
    ]),
  });
  assert.equal(pulls(rig), 4, "after finishing a push");
  rig.answerPulls(pos(101));
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  assert.equal(pulls(rig), 5, "when the periodic timer fires");
});

test("FR-057: the pull timer restarts each time a pull is sent, for 270,000 ms of active time", () => {
  const rig = Rig.synced();
  rig.boot();
  const sends = rig.emitted.map((e, i) => [e, i] as const).filter(([e]) => e.kind === "send");
  for (const [send, index] of sends) {
    if (send.kind !== "send" || send.request.kind !== "pull") continue;
    const timer = rig.emitted[index + 1] as DeviceEffect;
    assert.ok(timer.kind === "schedule-timer");
    assert.equal(timer.purpose, "periodic-pull");
    assert.equal(timer.delayMs, PULL_INTERVAL_MS);
  }
  assert.ok(PULL_INTERVAL_MS <= 300_000);
});

test("FR-057: a page that states more remain makes the next pull due as soon as it is processed", () => {
  const rig = Rig.synced();
  rig.boot();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [], { more: true, head: pos(300) }),
  });
  assert.equal(pulls(rig), 2);
});

test("FR-057: time while suspended does not count; the pull it would have caused is due on resume", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "app-state", state: "suspended" });
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  assert.equal(pulls(rig), 1, "no pull while suspended");
  rig.input({ kind: "app-state", state: "resumed" });
  assert.equal(pulls(rig), 2, "the pull is due on resume");
});

test("a resume with no timer missed makes no pull", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "app-state", state: "suspended" });
  rig.input({ kind: "app-state", state: "resumed" });
  assert.equal(pulls(rig), 1);
});
