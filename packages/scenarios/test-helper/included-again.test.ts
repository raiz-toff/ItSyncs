/**
 * Owner decision I (2026-11-22), "yes, fetch them": while A's rules exclude `projects`, B creates
 * `projects/p.md`. A records only an exclusion for it and holds none of its content. When A's rules
 * include `projects` again, A fetches the file's current revision by file ID and downloads it
 * (FR-049, FR-051, data-model `LocalExclusion`; seed 338). In the second case the user saved a file
 * of their own at that path on A meanwhile: A never overwrites it, sends it as a new file, the
 * server keeps it as a conflict copy (Table C row 4), and A then downloads B's file to the path. No
 * SP ID covers these cases, so they live here. The real machines drive the run, and every invariant
 * is checked at the end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { contentHash, World } from "#src/world.js";

const P = "projects/p.md";
const C2 = "content two";
const C9 = "content nine";

/** A excludes `projects`, then B creates P holding C2, which A records only as excluded. */
function skippedOnA(): World {
  const world = new World({ baseline: true });
  world.settle();
  world.deviceA.selectiveSync(["projects"]);
  world.settle();
  world.deviceB.create(P, C2);
  world.settle();
  world.expect.serverFile(P).toHold(C2);
  world.expect.deviceFile("A", P).toBeAbsent();
  const a = world.truth().devices.find((device) => device.device === "A");
  assert.deepEqual(
    a?.items.map((item) => [item.kind, item.path]),
    [["excluded", P]],
    "A holds only an exclusion for P",
  );
  return world;
}

function clean(world: World): void {
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
}

test("owner decision I: a file skipped under the rule is downloaded once the rule ends", () => {
  const world = skippedOnA();
  world.deviceA.selectiveSync([]);
  world.settle();

  world.expect.deviceFile("A", P).toHold(C2);
  const sentByA = world.run.ledger.log.sent.filter((sent) => sent.device === "A");
  assert.deepEqual(
    sentByA.map((sent) => sent.kind),
    [],
    "A sends nothing: it takes the server's file",
  );
  const a = world.truth().devices.find((device) => device.device === "A");
  assert.deepEqual(a?.items ?? [], [], "the exclusion is gone");
  clean(world);
});

test("owner decision I: a file the user saved at the path meanwhile is kept, and the server's file still arrives", () => {
  const world = skippedOnA();
  world.deviceA.create(P, C9);
  world.settle();
  world.deviceA.selectiveSync([]);
  world.settle();

  const sentByA = world.run.ledger.log.sent.filter((sent) => sent.device === "A");
  const create = sentByA.find((sent) => sent.kind === "create" && sent.path === P);
  assert.ok(create !== undefined, "A sends the user's file as a new file");
  assert.equal(create.contentHash, contentHash(C9));
  assert.ok(!sentByA.some((sent) => sent.kind === "delete"), "A sends no delete");
  world.expect.outcome(create.operationId, "conflict-copy");

  world.expect.serverFile(P).toHold(C2);
  world.expect.deviceFile("A", P).toHold(C2);
  world.expect.deviceFile("B", P).toHold(C2);
  const truth = world.truth();
  const latest = new Map<string, (typeof truth.server.revisions)[number]>();
  for (const revision of truth.server.revisions) latest.set(revision.file, revision);
  const copy = [...latest.values()].find(
    (revision) => revision.state === "live" && revision.contentHash === contentHash(C9),
  );
  assert.ok(copy !== undefined, "the user's content lives on the server as a copy");
  assert.notEqual(copy.path, P);
  world.expect.deviceFile("A", copy.path).toHold(C9);
  world.expect.deviceFile("B", copy.path).toHold(C9);
  clean(world);
});
