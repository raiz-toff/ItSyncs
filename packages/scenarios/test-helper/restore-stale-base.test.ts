/**
 * A restore of one file names the revision the owner saw as its base (FR-038, 2026-11-23). The
 * shape of random seed 841: B's edit of F is on its way to the server when the owner chooses to
 * restore an older revision of F from its timeline, while F's current revision is still R2. The
 * server commits B's edit first, then decides the restore through Table E on R2: it is `stale`, so
 * B's edit stays current and the restored content becomes a conflict copy in the same step. Before
 * the fix the server took F's latest revision at run time as the base and silently wrote the old
 * content over B's edit, which the owner never saw.
 *
 * The overlap is made as SP-302 makes it: every durable write of the server is held for a fixed
 * time (`flush-delay`), and the owner acts once B's committing push has reached the server. No SP
 * ID covers this case, so it lives here. The real machines drive the run, and every invariant is
 * checked at the end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { flushDelayFault, type TrueState } from "@obsidockd/sim-kernel";
import {
  BASELINE_CONTENT,
  BASELINE_FILE,
  BASELINE_PATH,
  BASELINE_REVISION,
} from "#src/baseline.js";
import { contentHash, requestSent, World } from "#src/world.js";

const F: string = BASELINE_PATH;
const C2 = "content two";
const C3 = "content three";
const STORAGE_HOLD_MS = 300;

function slowWorld(): World {
  return new World({
    baseline: true,
    faults: {
      registrations: [
        flushDelayFault({
          odds: { numerator: 1, denominator: 1 },
          minMs: STORAGE_HOLD_MS,
          maxMs: STORAGE_HOLD_MS,
          nodes: "server",
        }),
      ],
      enabled: ["flush-delay"],
    },
  });
}

function historyOf(truth: TrueState, file: string) {
  return truth.server.revisions
    .filter((revision) => revision.file === file)
    .sort((a, b) => a.ordinal - b.ordinal);
}

test("FR-038: a restore of one file chosen before B's edit commits becomes a conflict copy, and B's edit stays", () => {
  const world = slowWorld();
  world.settle();
  world.deviceA.edit(F, C2);
  world.settle();
  const r2 = historyOf(world.truth(), BASELINE_FILE).at(-1);
  assert.equal(r2?.contentHash, contentHash(C2), "F's current revision is R2 holding C2");

  // B's edit reaches the server and is still being written when the owner restores R1.
  world.deviceB.edit(F, C3);
  world.settleUntil(requestSent("B", "push", 2));
  world.advance(60);
  assert.equal(
    historyOf(world.truth(), BASELINE_FILE).at(-1)?.revisionId,
    r2?.revisionId,
    "the owner chooses while R2 is still current",
  );
  world.owner.decide("restore-file", BASELINE_REVISION);
  world.settle();

  const history = historyOf(world.truth(), BASELINE_FILE);
  const r3 = history[2];
  assert.equal(history.length, 3, "the restore adds no revision to F");
  assert.equal(r3?.contentHash, contentHash(C3), "B's edit is F's current revision");
  assert.equal(r3?.origin, "device");
  const copies = world
    .truth()
    .server.revisions.filter(
      (revision) => revision.origin === "restore" && revision.entryKind === "conflict-copy",
    );
  assert.equal(copies.length, 1, "the restored content is one conflict copy");
  assert.equal(copies[0]?.contentHash, contentHash(BASELINE_CONTENT));
  assert.ok((copies[0]?.seq ?? 0n) > (r3?.seq ?? 0n), "committed after B's edit");
  world.expect.serverFile(F).toHold(C3);
  world.expect.serverFile(copies[0]?.path as string).toHold(BASELINE_CONTENT);
  for (const device of ["A", "B"] as const) {
    world.expect.deviceFile(device, F).toHold(C3);
    world.expect.deviceFile(device, copies[0]?.path as string).toHold(BASELINE_CONTENT);
  }
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});

test("FR-038: a restore chosen with nothing in between commits on the revision the owner saw", () => {
  const world = slowWorld();
  world.settle();
  world.deviceA.edit(F, C2);
  world.settle();
  world.owner.decide("restore-file", BASELINE_REVISION);
  world.settle();
  const history = historyOf(world.truth(), BASELINE_FILE);
  assert.equal(history.length, 3);
  assert.equal(history[2]?.origin, "restore");
  assert.equal(history[2]?.contentHash, contentHash(BASELINE_CONTENT));
  world.expect.serverFile(F).toHold(BASELINE_CONTENT);
  world.expect.deviceFile("B", F).toHold(BASELINE_CONTENT);
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});
