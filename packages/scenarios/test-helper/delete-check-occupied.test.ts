/**
 * Owner decision F (2026-11-22, "keep it safe") on a running device: a delete event decided after the
 * user put a new file at the same path. Device A never goes down. The user deletes F at
 * `notes/a.md` and at once saves a brand-new file there, before A has handled the delete event (its
 * events wait in the in-memory list, FR-136). A's delete check then finds a file at the path, so it
 * queues no delete (FR-130), and it records the save as an edit of F, the file it still binds there.
 * The user-visible result is the same-path case of decision F: the new content reaches the server as
 * F's next revision and no delete is sent. No SP ID covers this case, so it lives here. The real
 * machines drive the run, and every invariant is checked at the end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASELINE_FILE, BASELINE_PATH } from "#src/baseline.js";
import { contentHash, World } from "#src/world.js";

const F: string = BASELINE_PATH;
const C9 = "content nine";

test("owner decision F: a running device whose delete check finds a new file at the path sends it as an edit", () => {
  const world = new World({ baseline: true });
  world.settle();
  world.deviceA.remove(F);
  world.deviceA.create(F, C9);
  world.settle();

  const sentByA = world.run.ledger.log.sent.filter((sent) => sent.device === "A");
  assert.ok(!sentByA.some((sent) => sent.kind === "delete"), "A sends no delete (FR-130)");
  const edit = sentByA.find((sent) => sent.kind === "edit");
  assert.ok(edit !== undefined, "A sends the new content as an edit of the bound file");
  assert.equal(edit.file, BASELINE_FILE);
  assert.equal(edit.contentHash, contentHash(C9));
  world.expect.outcome(edit.operationId, "committed");
  world.expect.serverFile(F).toHold(C9);
  world.expect.deviceFile("B", F).toHold(C9);
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});
