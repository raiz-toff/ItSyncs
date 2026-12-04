/**
 * Owner decision C (2026-11-22): a move queued behind an edit that ends as a conflict copy follows
 * the copy (FR-030, FR-026). A edits F to C2 and moves it to `archive/a.md` before the edit is
 * decided. B's edit of F to C3 commits first, so A's edit is stale and ends as a conflict copy G.
 * The user's content, now G, ends at the path the user chose, and B's version stays at F's path.
 * No SP ID covers this case, so it lives here. The real machines drive the run, and every invariant
 * is checked at the end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASELINE_FILE, BASELINE_PATH } from "#src/baseline.js";
import { contentHash, requestSent, World } from "#src/world.js";

const C2 = "content two";
const C3 = "content three";
const F: string = BASELINE_PATH;
const CHOSEN = "archive/a.md";

test("FR-030, FR-026: a move queued behind an edit that ends as a conflict copy moves the copy to the user's path", () => {
  const world = new World({ baseline: true });
  // A's push is held, so B's edit commits first and A's edit, based on R1, comes back stale.
  world.network.fault(
    { channel: "request", from: "A", to: "server", kind: "push" },
    { kind: "delay", byMs: 3_000 },
  );
  world.deviceA.edit(F, C2);
  world.settleUntil(requestSent("A", "push"));
  // The edit is in flight, so the user's move is queued behind it.
  world.deviceA.move(F, CHOSEN);
  world.deviceB.edit(F, C3);
  world.settle();

  const sentByA = world.run.ledger.log.sent.filter((sent) => sent.device === "A");
  const copy = sentByA.find((sent) => sent.kind === "conflict-copy");
  assert.ok(copy !== undefined, "A pushed a conflict copy holding C2");
  world.expect.outcome(copy.operationId, "conflict-copy");

  const truth = world.truth();
  const holdingC2 = truth.server.revisions.filter(
    (revision) => revision.contentHash === contentHash(C2),
  );
  const g = holdingC2[0]?.file;
  assert.ok(g !== undefined && g !== BASELINE_FILE, "C2 is held by a new file, the copy");
  const move = sentByA.find((sent) => sent.kind === "move");
  assert.ok(move !== undefined, "A pushed the user's move");
  assert.equal(move.file, g, "the move names the copy file");
  world.expect.outcome(move.operationId, "committed");

  world.expect.serverFile(CHOSEN).toHold(C2);
  world.expect.serverFile(F).toHold(C3);
  world.expect.deviceFile("A", CHOSEN).toHold(C2);
  world.expect.deviceFile("A", F).toHold(C3);
  world.expect.deviceFile("B", CHOSEN).toHold(C2);
  world.expect.deviceFile("B", F).toHold(C3);
  const latest = new Map<string, (typeof truth.server.revisions)[number]>();
  for (const revision of truth.server.revisions) latest.set(revision.file, revision);
  const live = [...latest.values()].filter((revision) => revision.state === "live");
  assert.deepEqual(
    live.map((revision) => revision.path).sort(),
    [CHOSEN, F].sort(),
    "no file is left at the copy's name",
  );
  const a = truth.devices.find((device) => device.device === "A");
  assert.ok(a !== undefined);
  assert.deepEqual(
    a.removals.map((removal) => removal.path),
    [],
    "A removed no local file",
  );
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});
