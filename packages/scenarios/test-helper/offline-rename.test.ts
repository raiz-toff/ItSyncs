/**
 * Owner decision F (2026-11-22), "keep it safe": a rename the device never saw. While A is down, the
 * user renames F from `notes/a.md` to `archive/a.md`. When A starts again its scan finds F's file
 * absent and a new file at `archive/a.md`. A sends no delete and no move (FR-045, FR-119): it records
 * a missing item for F and sends the new file as a create, a new server file with fresh history.
 * F stays live on the server at its old path. The second case deletes F while A is down and saves a
 * new file at the same path, which A sends as an edit of F, the only thing it can tell. No SP ID
 * covers these cases, so they live here. The real machines drive the run, and every invariant is
 * checked at the end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASELINE_CONTENT, BASELINE_FILE, BASELINE_PATH } from "#src/baseline.js";
import { contentHash, World } from "#src/world.js";

const F: string = BASELINE_PATH;
const RENAMED = "archive/a.md";
const C9 = "content nine";

test("owner decision F: a rename made while the device is down gives a missing item and a new file", () => {
  const world = new World({ baseline: true });
  world.settle();
  world.deviceA.crash();
  world.deviceA.move(F, RENAMED);
  world.deviceA.restart();
  world.settle();

  const sentByA = world.run.ledger.log.sent.filter((sent) => sent.device === "A");
  assert.deepEqual(
    sentByA.filter((sent) => sent.kind === "delete" || sent.kind === "move"),
    [],
    "A sends no delete and no move for a file that vanished while it was down",
  );
  const create = sentByA.find((sent) => sent.kind === "create" && sent.path === RENAMED);
  assert.ok(create !== undefined, "A sends the file it found at the new path as a create");
  world.expect.outcome(create.operationId, "committed");

  const truth = world.truth();
  const latest = new Map<string, (typeof truth.server.revisions)[number]>();
  for (const revision of truth.server.revisions) latest.set(revision.file, revision);
  const live = [...latest.values()].filter((revision) => revision.state === "live");
  assert.deepEqual(live.map((revision) => revision.path).sort(), [RENAMED, F].sort());
  const renamed = live.find((revision) => revision.path === RENAMED);
  assert.ok(renamed !== undefined && renamed.file !== BASELINE_FILE, "a new server file");
  assert.equal(
    truth.server.revisions.filter((revision) => revision.file === renamed.file).length,
    1,
    "the new file starts with fresh history",
  );
  world.expect.serverFile(F).toHold(BASELINE_CONTENT);
  world.expect.deviceFile("B", F).toHold(BASELINE_CONTENT);
  world.expect.deviceFile("B", RENAMED).toHold(BASELINE_CONTENT);
  const a = truth.devices.find((device) => device.device === "A");
  assert.ok(a !== undefined);
  assert.deepEqual(
    a.items.map((item) => [item.kind, item.file, item.path]),
    [["missing", BASELINE_FILE, F]],
    "A reports F missing at its old path",
  );
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});

test("owner decision F: a file deleted while down and saved anew at its path is sent as an edit of it", () => {
  const world = new World({ baseline: true });
  world.settle();
  world.deviceA.crash();
  world.deviceA.remove(F);
  world.deviceA.create(F, C9);
  world.deviceA.restart();
  world.settle();

  const sentByA = world.run.ledger.log.sent.filter((sent) => sent.device === "A");
  assert.ok(!sentByA.some((sent) => sent.kind === "delete"), "A sends no delete");
  const edit = sentByA.find((sent) => sent.kind === "edit");
  assert.ok(edit !== undefined, "A sends the new content as an edit of the bound file");
  assert.equal(edit.file, BASELINE_FILE);
  assert.equal(edit.contentHash, contentHash(C9));
  world.expect.serverFile(F).toHold(C9);
  world.expect.deviceFile("B", F).toHold(C9);
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});

test("owner decision F: a queued create whose file vanished while down is sent, then reported missing", () => {
  const world = new World({ baseline: true });
  world.settle();
  const NEW = "notes/new.md";
  // A's push is lost, so the create is still queued when A goes down.
  world.network.fault(
    { channel: "request", from: "A", to: "server", kind: "push" },
    { kind: "drop" },
  );
  world.deviceA.create(NEW, C9);
  world.advance(500);
  world.deviceA.crash();
  world.deviceA.remove(NEW);
  world.deviceA.restart();
  world.settle();

  const sentByA = world.run.ledger.log.sent.filter((sent) => sent.device === "A");
  assert.ok(!sentByA.some((sent) => sent.kind === "delete"), "A sends no delete");
  const create = sentByA.find((sent) => sent.kind === "create" && sent.path === NEW);
  assert.ok(create !== undefined, "the queued create is still sent with the user's bytes");
  world.expect.serverFile(NEW).toHold(C9);
  world.expect.deviceFile("B", NEW).toHold(C9);
  const a = world.truth().devices.find((device) => device.device === "A");
  assert.deepEqual(
    a?.items.map((item) => [item.kind, item.path]),
    [["missing", NEW]],
    "A reports the new file missing",
  );
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});
