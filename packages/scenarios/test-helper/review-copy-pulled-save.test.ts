/**
 * REVIEW P5: copy-already-pulled (FR-030) plus a user save on B made while B's conflict copy is in
 * flight. B's save C5 must survive somewhere and the run must converge with no violation.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASELINE_PATH } from "#src/baseline.js";
import { contentHash, requestSent, World } from "#src/world.js";

const C2 = "content two";
const C3 = "content three";
const C5 = "content five";
const F: string = BASELINE_PATH;

test("REVIEW P5: a save after B's conflict copy of an already-pulled copy keeps the save", () => {
  const world = new World({ baseline: true, devices: ["A", "B", "C"] });
  world.network.fault(
    { channel: "request", from: "A", to: "server", kind: "push" },
    { kind: "delay", byMs: 3_000 },
  );
  world.network.fault(
    { channel: "request", from: "B", to: "server", kind: "push" },
    { kind: "delay", byMs: 9_000 },
  );
  world.deviceA.edit(F, C2);
  world.deviceB.edit(F, C2);
  world.device("C").edit(F, C3);
  const ledger = world.run.ledger;
  let guard = 0;
  while (!ledger.log.sent.some((s) => s.device === "B" && s.kind === "conflict-copy")) {
    world.settleUntil(requestSent("B", "push"));
    guard += 1;
    assert.ok(guard < 10, "B never pushed a conflict copy");
  }
  world.deviceB.edit(F, C5);
  world.settle();

  const truth = world.truth();
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
  assert.ok(
    truth.server.revisions.some((r) => r.contentHash === contentHash(C5)),
    "B's save C5 reached the server",
  );
});
