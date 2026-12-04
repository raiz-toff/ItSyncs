/**
 * Owner decision F2 (2026-11-22), which follows from decision F ("keep it safe", no rename
 * detection): a file moved, while the device is down, onto the path of another file that left.
 * While A is down, the user removes F from `notes/a.md` (deletes it, or moves it away) and then
 * moves synced file B from `notes/b.md` onto `notes/a.md`. When A starts again it still binds
 * `notes/a.md` to F and finds other bytes there, and finds B's path empty. It cannot tell that from
 * an edit of F, so it sends B's bytes as an edit of F and records a missing item for B (FR-045,
 * FR-119). B's own server file stays at `notes/b.md`. No SP ID covers this case, so it lives here.
 * The real machines drive the run, and every invariant is checked at the end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASELINE_CONTENT, BASELINE_FILE, BASELINE_PATH } from "#src/baseline.js";
import { contentHash, World } from "#src/world.js";

const F: string = BASELINE_PATH;
const B_PATH = "notes/b.md";
const B_CONTENT = "content of b";
const AWAY = "archive/a.md";

/** A world where both devices hold F and B, each synced as its own server file. */
function withTwoFiles(): { world: World; fileB: string } {
  const world = new World({ baseline: true });
  world.settle();
  world.deviceA.create(B_PATH, B_CONTENT);
  world.settle();
  const revision = world.truth().server.revisions.find((r) => r.path === B_PATH);
  assert.ok(revision !== undefined && revision.file !== BASELINE_FILE, "B has its own server file");
  return { world, fileB: revision.file };
}

/** What every case checks after A has started again and the run has settled. */
function expectEditOfF(world: World, fileB: string): void {
  const sentByA = world.run.ledger.log.sent.filter((sent) => sent.device === "A");
  assert.deepEqual(
    sentByA.filter((sent) => sent.kind === "delete" || sent.kind === "move"),
    [],
    "A sends no delete and no move for what it never saw",
  );
  const edit = sentByA.find((sent) => sent.kind === "edit" && sent.file === BASELINE_FILE);
  assert.ok(edit !== undefined, "A sends the bytes at F's path as an edit of F");
  assert.equal(edit.contentHash, contentHash(B_CONTENT));
  world.expect.outcome(edit.operationId, "committed");
  world.expect.serverFile(F).toHold(B_CONTENT);
  world.expect.serverFile(B_PATH).toHold(B_CONTENT);
  world.expect.deviceFile("B", F).toHold(B_CONTENT);
  world.expect.deviceFile("B", B_PATH).toHold(B_CONTENT);
  const live = new Map<string, string>();
  for (const revision of world.truth().server.revisions) {
    if (revision.state === "live") live.set(revision.file, revision.path);
    else live.delete(revision.file);
  }
  assert.equal(live.get(fileB), B_PATH, "B's own server file stays live at its path");
  const a = world.truth().devices.find((device) => device.device === "A");
  assert.deepEqual(
    a?.items.map((item) => [item.kind, item.file, item.path]),
    [["missing", fileB, B_PATH]],
    "A reports B's server file missing at B's old path",
  );
}

test("owner decision F2: F deleted and B moved onto its path while down is sent as an edit of F", () => {
  const { world, fileB } = withTwoFiles();
  world.deviceA.crash();
  world.deviceA.remove(F);
  world.deviceA.move(B_PATH, F);
  world.deviceA.restart();
  world.settle();

  expectEditOfF(world, fileB);
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});

test("owner decision F2: F moved away and B moved onto its path while down gives an edit of F and a new file", () => {
  const { world, fileB } = withTwoFiles();
  world.deviceA.crash();
  world.deviceA.move(F, AWAY);
  world.deviceA.move(B_PATH, F);
  world.deviceA.restart();
  world.settle();

  expectEditOfF(world, fileB);
  const create = world.run.ledger.log.sent.find(
    (sent) => sent.device === "A" && sent.kind === "create" && sent.path === AWAY,
  );
  assert.ok(create !== undefined, "A sends the file it found where F went as a create");
  world.expect.serverFile(AWAY).toHold(BASELINE_CONTENT);
  world.expect.deviceFile("B", AWAY).toHold(BASELINE_CONTENT);
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});
