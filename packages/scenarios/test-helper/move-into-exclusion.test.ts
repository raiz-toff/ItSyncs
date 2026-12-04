/**
 * Owner decision H (2026-11-22), "move it, then stop syncing it": device A excludes `archive/` and
 * holds F at `notes/a.md`. Device B moves F to `archive/a.md`. A pulls the move, moves its local
 * file there, records an exclusion for it at the new path and ends the binding: its folders match
 * B's, later local edits stay local, and nothing is deleted. The second case finds `archive/a.md`
 * already taken on A by a local file A does not sync: A keeps F where it is, with a blocked item
 * naming the occupied path, and moves it once the path is free. No SP ID covers these cases, so
 * they live here. The real machines drive the run, and every invariant is checked at the end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TrueState } from "@obsidockd/sim-kernel";
import { BASELINE_CONTENT, BASELINE_FILE, BASELINE_PATH } from "#src/baseline.js";
import { World } from "#src/world.js";

const F: string = BASELINE_PATH;
const ARCHIVED = "archive/a.md";
const C2 = "content two";
const C9 = "content nine";

function deviceOf(truth: TrueState, name: string) {
  const device = truth.devices.find((d) => d.device === name);
  assert.ok(device !== undefined);
  return device;
}

function cleanFinish(world: World): void {
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
}

test("decision H: a pulled move into a folder the device excludes moves the file there and ends its syncing", () => {
  const world = new World({ baseline: true });
  world.settle();
  world.deviceA.selectiveSync(["archive"]);
  world.settle();
  world.deviceB.move(F, ARCHIVED);
  world.settle();

  world.expect.serverFile(ARCHIVED).toHold(BASELINE_CONTENT);
  world.expect.deviceFile("B", ARCHIVED).toHold(BASELINE_CONTENT);
  world.expect.deviceFile("A", ARCHIVED).toHold(BASELINE_CONTENT);
  world.expect.deviceFile("A", F).toBeAbsent();
  const a = deviceOf(world.truth(), "A");
  assert.ok(!a.bindings.some((b) => b.file === BASELINE_FILE), "A keeps no binding for F");
  assert.deepEqual(
    a.items.map((item) => [item.kind, item.file, item.path]),
    [["excluded", BASELINE_FILE, ARCHIVED]],
    "A records F as excluded at its new path",
  );
  assert.deepEqual(a.removals, [], "A removed no local file");

  // A later local edit on A stays local.
  world.deviceA.edit(ARCHIVED, C2);
  world.settle();
  const sentByA = world.run.ledger.log.sent.filter((sent) => sent.device === "A");
  assert.deepEqual(
    sentByA.map((sent) => sent.kind),
    [],
    "A sends nothing for F: no delete, no move, no edit",
  );
  world.expect.deviceFile("A", ARCHIVED).toHold(C2);
  world.expect.serverFile(ARCHIVED).toHold(BASELINE_CONTENT);
  world.expect.deviceFile("B", ARCHIVED).toHold(BASELINE_CONTENT);
  cleanFinish(world);
});

test("decision H, owner decision B: an occupied target keeps the file where it is with an item naming the path, until the path is free", () => {
  const world = new World({ baseline: true });
  world.settle();
  world.deviceA.selectiveSync(["archive"]);
  world.settle();
  world.deviceA.create(ARCHIVED, C9);
  world.settle();
  world.deviceB.move(F, ARCHIVED);
  world.settle();

  world.expect.deviceFile("A", ARCHIVED).toHold(C9);
  world.expect.deviceFile("A", F).toHold(BASELINE_CONTENT);
  const a = deviceOf(world.truth(), "A");
  assert.ok(
    a.bindings.some((b) => b.file === BASELINE_FILE && b.path === F),
    "A keeps F bound at its path",
  );
  assert.deepEqual(
    a.items.map((item) => [item.kind, item.file, item.path, item.targetPath ?? null]),
    [["blocked", BASELINE_FILE, F, ARCHIVED]],
    "A reports F blocked at its path, naming the occupied target",
  );
  assert.deepEqual(
    world.run.ledger.log.sent.filter((sent) => sent.device === "A"),
    [],
    "A sends nothing: not the file it keeps out of sync, and no delete or move",
  );

  // The user removes the local file in the excluded folder; A then moves F there.
  world.deviceA.remove(ARCHIVED);
  world.deviceA.resumeSync();
  world.settle();
  world.expect.deviceFile("A", ARCHIVED).toHold(BASELINE_CONTENT);
  world.expect.deviceFile("A", F).toBeAbsent();
  const after = deviceOf(world.truth(), "A");
  assert.ok(!after.bindings.some((b) => b.file === BASELINE_FILE));
  assert.deepEqual(
    after.items.map((item) => [item.kind, item.file, item.path]),
    [["excluded", BASELINE_FILE, ARCHIVED]],
  );
  cleanFinish(world);
});
