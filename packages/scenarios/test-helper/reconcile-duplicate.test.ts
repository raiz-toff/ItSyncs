/**
 * Owner decision J (2026-11-22), "accept the duplicate". A is down while B moves F from
 * `notes/a.md` to `archive/a.md`, and the server's epoch then changes. A's cold-start reconcile
 * offers its file at `notes/a.md`; Table K row 6 answers `held-local` (F's bytes were once there),
 * and A fetches F at `archive/a.md`, so A keeps the same content at two paths. When the user then
 * edits the held file, A sends it as a create of a new server file (FR-074). F was moved under A
 * while the reconcile ran, so the reconcile has duplicated it: nothing is lost, and the checker
 * accepts the second server file. (A file the user moves during a reconcile is, in the simple case,
 * sent as a move after the reconcile and stays one file.) No SP ID covers this case. The real
 * machines drive the run, and every invariant is checked at the end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASELINE_CONTENT, BASELINE_FILE, BASELINE_PATH } from "#src/baseline.js";
import { World } from "#src/world.js";

const F: string = BASELINE_PATH;
const MOVED = "archive/a.md";
const C9 = "content nine";

test("owner decision J: a file moved under a reconcile ends as two server files, nothing lost", () => {
  const world = new World({ baseline: true });
  world.settle();
  world.deviceA.crash();
  world.deviceB.move(F, MOVED);
  world.settle();
  world.server.crash("deliver");
  world.server.replaceSecret();
  world.server.restart();
  world.deviceA.restart();
  world.settle();

  const a = world.truth().devices.find((device) => device.device === "A");
  assert.ok(a !== undefined);
  assert.deepEqual(
    a.files.map((f) => f.path).sort(),
    [F, MOVED].sort(),
    "after its reconcile A keeps F's content at both paths",
  );

  world.deviceA.edit(F, C9);
  world.settle();
  const sentByA = world.run.ledger.log.sent.filter((sent) => sent.device === "A");
  assert.ok(
    sentByA.some((sent) => sent.kind === "reconcile-offer" && sent.path === F),
    "A offered its file at the old path in the reconcile",
  );
  const create = sentByA.find((sent) => sent.kind === "create" && sent.path === F);
  assert.ok(create !== undefined, "A sends the changed held file as a create");
  world.expect.outcome(create.operationId, "committed");
  world.expect.serverFile(MOVED).toHold(BASELINE_CONTENT);
  world.expect.serverFile(F).toHold(C9);
  world.expect.deviceFile("B", F).toHold(C9);
  world.expect.deviceFile("B", MOVED).toHold(BASELINE_CONTENT);
  const paths = new Map<string, string>();
  for (const revision of world.truth().server.revisions) paths.set(revision.file, revision.path);
  assert.equal(paths.get(BASELINE_FILE), MOVED, "F itself stays where B moved it");
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});
