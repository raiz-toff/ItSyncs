/**
 * Owner decision P (2026-11-23), "keep it safe": FR-068 stands as written. A cannot reach the server
 * while the user saves C2 over F at `notes/a.md` and then deletes the file, so A's queue holds the
 * edit and the delete. While A is down, B moves F to `archive/a.md`, and the server's epoch then
 * changes. A's cold-start reconcile discards the queued delete unsent and offers the queued content
 * C2 at `notes/a.md`, marked as coming from a queued operation. No live file is there any more, so
 * Table K row 7 commits the offer as a new server file. The file the user deleted comes back holding
 * the queued content, on the server and on both devices; F itself stays where B moved it. The queued
 * content is kept and the delete does not win. No SP ID covers this case. The real machines drive the
 * run, and every invariant is checked at the end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASELINE_CONTENT, BASELINE_FILE, BASELINE_PATH } from "#src/baseline.js";
import { World } from "#src/world.js";

const F: string = BASELINE_PATH;
const MOVED = "archive/a.md";
const C2 = "content two";

test("owner decision P: queued work of a file the user then deleted comes back as a new server file", () => {
  const world = new World({ baseline: true });
  world.settle();

  world.server.crash("deliver");
  world.deviceA.edit(F, C2);
  world.settle();
  world.deviceA.remove(F);
  world.settle();
  world.deviceA.crash();
  world.server.restart();
  world.deviceB.move(F, MOVED);
  world.settle();
  world.server.crash("deliver");
  world.server.replaceSecret();
  world.server.restart();
  world.deviceA.restart();
  world.settle();

  const sentByA = world.run.ledger.log.sent.filter((sent) => sent.device === "A");
  assert.deepEqual(
    sentByA.filter((sent) => sent.kind === "delete"),
    [],
    "A never sends the delete it had queued (FR-068)",
  );
  const offer = sentByA.find((sent) => sent.kind === "reconcile-offer" && sent.path === F);
  assert.ok(offer !== undefined, "A offers the queued content at the path the file had");
  assert.equal(offer.fromQueuedOperation, true, "the offer is marked as from a queued operation");
  world.expect.outcome(offer.operationId, "committed");

  world.expect.serverFile(MOVED).toHold(BASELINE_CONTENT);
  world.expect.serverFile(F).toHold(C2);
  const truth = world.truth();
  const latest = new Map<string, (typeof truth.server.revisions)[number]>();
  for (const revision of truth.server.revisions) latest.set(revision.file, revision);
  assert.equal(latest.get(BASELINE_FILE)?.path, MOVED, "F itself stays where B moved it");
  assert.equal(latest.get(BASELINE_FILE)?.state, "live", "F is not deleted");
  const back = [...latest.values()].find((revision) => revision.path === F);
  assert.ok(back !== undefined && back.file !== BASELINE_FILE, "a new server file is at the path");
  assert.equal(back.state, "live");
  for (const device of ["A", "B"] as const) {
    world.expect.deviceFile(device, F).toHold(C2);
    world.expect.deviceFile(device, MOVED).toHold(BASELINE_CONTENT);
  }
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});
