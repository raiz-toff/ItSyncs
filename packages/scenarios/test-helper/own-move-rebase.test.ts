/**
 * R4-M2: a change the user makes to a file they just moved, before the device has applied its own
 * move's entry, goes on from the move's revision when nothing else changed the file (FR-026). It
 * neither undoes the move nor conflicts with it. SP-223 is the counterpart where another device's
 * content makes the change stale; these are the runs where no one else touched the file. The real
 * machines drive every run, and every invariant is checked at the end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASELINE_CONTENT, BASELINE_PATH } from "#src/baseline.js";
import { requestSent, responseArrived, World } from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const A_PATH: string = BASELINE_PATH;
const B_PATH = "notes/b.md";
const C_PATH = "notes/c.md";

/** A moved F to notes/b.md and the move's acknowledgement has just reached A. */
function moveAcknowledged(): World {
  const world = new World({ baseline: true });
  world.deviceA.move(A_PATH, B_PATH);
  world.settleUntil(responseArrived("A", "push-result"));
  return world;
}

function finishClean(world: World): void {
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
}

test("R4-M2: a delete recorded while A's own move is outstanding commits after the move", () => {
  const world = new World({ baseline: true });
  world.deviceA.move(A_PATH, B_PATH);
  world.settleUntil(requestSent("A", "push"));
  world.deviceA.remove(B_PATH);
  world.settle();
  world.expect.outcome("O1", "committed");
  world.expect.outcome("O2", "committed");
  world.expect.serverFile(B_PATH).toBeAbsent();
  world.expect.serverFile(A_PATH).toBeAbsent();
  world.expect.deviceFile("A", A_PATH).toBeAbsent();
  world.expect.deviceFile("B", B_PATH).toBeAbsent();
  world.expect.queue("A").toHaveLength(0);
  finishClean(world);
});

test("R4-M2: a delete recorded after A's own move was acknowledged commits", () => {
  const world = moveAcknowledged();
  world.deviceA.remove(B_PATH);
  world.settle();
  world.expect.outcome("O2", "committed");
  world.expect.serverFile(B_PATH).toBeAbsent();
  world.expect.serverFile(A_PATH).toBeAbsent();
  world.expect.deviceFile("A", A_PATH).toBeAbsent();
  world.expect.queue("A").toHaveLength(0);
  finishClean(world);
});

test("R4-M2: an edit recorded after A's own move was acknowledged commits at the moved path", () => {
  const world = moveAcknowledged();
  world.deviceA.edit(B_PATH, C2);
  world.settle();
  world.expect.serverFile(B_PATH).toHold(C2);
  world.expect.serverFile(A_PATH).toBeAbsent();
  world.expect.deviceFile("A", B_PATH).toHold(C2);
  world.expect.deviceFile("A", A_PATH).toBeAbsent();
  world.expect.deviceFile("B", B_PATH).toHold(C2);
  world.expect.that("no conflict copy was made", (truth) =>
    truth.server.revisions.every((r) => r.path === A_PATH || r.path === B_PATH),
  );
  finishClean(world);
});

test("R4-M2: a further move recorded after A's own move was acknowledged commits", () => {
  const world = moveAcknowledged();
  world.deviceA.move(B_PATH, C_PATH);
  world.settle();
  world.expect.outcome("O2", "committed");
  world.expect.serverFile(C_PATH).toHold(C1);
  world.expect.serverFile(B_PATH).toBeAbsent();
  world.expect.deviceFile("A", C_PATH).toHold(C1);
  world.expect.deviceFile("A", B_PATH).toBeAbsent();
  world.expect.deviceFile("B", C_PATH).toHold(C1);
  finishClean(world);
});
