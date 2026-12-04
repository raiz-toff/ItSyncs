/**
 * SP-071 in the other order: B has already pulled copy G, made by A's conflict copy of C2, before
 * its own conflict copy of C2 comes back `already-present` naming G (FR-030). B's local file at
 * F's path was never deleted by the user, so B must neither remove it nor push a delete of F
 * (INV-3); it takes F's current content, and G stays at its own path. SP-071 itself holds B's copy
 * back so it reaches the server before B pulls G; T3 allows one declaration per SP ID, so this
 * ordering lives here. The real machines drive the run, and every invariant is checked at the end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASELINE_FILE, BASELINE_PATH } from "#src/baseline.js";
import { contentHash, World } from "#src/world.js";

const C2 = "content two";
const C3 = "content three";
const F: string = BASELINE_PATH;

test("FR-030, INV-3: a conflict copy already-present naming a copy B already pulled deletes nothing", () => {
  const world = new World({ baseline: true, devices: ["A", "B", "C"] });
  // C commits C3 while both edits of C2 are held, so both are stale. B's edit is held longer, so A's
  // conflict copy has made G by the time B's edit is answered, and the pull that follows B's push
  // brings G to B before B resolves its stale edit into a conflict copy of its own.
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
  world.settle();

  const ledger = world.run.ledger;
  const sentByB = ledger.log.sent.filter((sent) => sent.device === "B");
  const copyFromB = sentByB.find((sent) => sent.kind === "conflict-copy");
  assert.ok(copyFromB !== undefined, "B pushed a conflict copy");
  world.expect.outcome(copyFromB.operationId, "already-present");
  assert.ok(
    !sentByB.some((sent) => sent.kind === "delete"),
    "B never pushed a delete the user did not make",
  );
  const truth = world.truth();
  const b = truth.devices.find((device) => device.device === "B");
  assert.ok(b !== undefined);
  assert.deepEqual(
    b.removals.map((removal) => removal.path),
    [],
    "B removed no local file",
  );
  const f = truth.server.revisions.filter((revision) => revision.file === BASELINE_FILE);
  assert.ok(
    f.every((revision) => revision.state === "live"),
    "F was never deleted",
  );
  world.expect.serverFile(F).toHold(C3);
  world.expect.deviceFile("B", F).toHold(C3);
  assert.equal(
    truth.server.revisions.filter((revision) => revision.contentHash === contentHash(C2)).length,
    1,
    "C2 is held once, by G",
  );
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});
