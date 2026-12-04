/**
 * A plain file removed from the server's disk by accident, and put back by the owner's restore of
 * its newest version (FR-141): no revision, nothing sent to a device, the missing finding ended by
 * the step that writes it. No SP ID covers this case, so it lives here. The real machines drive
 * each run, the ledger records every disk change the harness makes, and every invariant is checked
 * at the end: a plain file that stays away after the put-back commit is reported under INV-1.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type CrashPointId, SCRIPTED_VAULT, type TrueState } from "@obsidockd/sim-kernel";
import {
  BASELINE_CONTENT,
  BASELINE_FILE,
  BASELINE_PATH,
  BASELINE_REVISION,
} from "#src/baseline.js";
import { contentHash, World } from "#src/world.js";

const F: string = BASELINE_PATH;
const C2 = "content two";
const C3 = "content three";
/** A little more than the server waits before it tries an unapplied plain step again. */
const RETRY_MS = 61_000;

function settled(seed?: number): World {
  const world = new World({ baseline: true, ...(seed === undefined ? {} : { seed }) });
  world.settle();
  return world;
}

/** The server's disk watcher reports a change at a path. */
function watch(world: World, path: string): void {
  world.serverOriginChange({
    origin: "disk-watcher",
    vault: SCRIPTED_VAULT,
    path: path as typeof BASELINE_PATH,
  });
}

function goesMissing(world: World): void {
  world.server.removePlainFile(F);
  watch(world, F);
  world.settle();
  assert.deepEqual(findingsAt(world.truth()), [["missing", "flagged"]]);
}

function findingsAt(truth: TrueState, path: string = F) {
  return truth.server.diskFindings
    .filter((finding) => finding.path === path)
    .map((finding) => [finding.category, finding.state]);
}

function historyOf(truth: TrueState, file: string) {
  return truth.server.revisions
    .filter((revision) => revision.file === file)
    .sort((a, b) => a.ordinal - b.ordinal);
}

const newest = (world: World): string =>
  historyOf(world.truth(), BASELINE_FILE).at(-1)?.revisionId as string;

function endsClean(world: World): void {
  assert.deepEqual(
    world.finish().violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
}

test("FR-141: the owner's restore of the newest version puts a missing plain file back, and no device hears of it", () => {
  const world = settled();
  goesMissing(world);
  const before = world.truth();
  world.owner.decide("restore-file", BASELINE_REVISION);
  world.settle();

  world.expect.plainFile(F).toHold(BASELINE_CONTENT);
  assert.deepEqual(findingsAt(world.truth()), [["missing", "resolved"]]);
  assert.equal(historyOf(world.truth(), BASELINE_FILE).length, 1, "no revision was added");
  assert.equal(
    world.truth().server.journal.length,
    before.server.journal.length,
    "no journal entry",
  );
  for (const device of ["A", "B"] as const) {
    world.expect.deviceFile(device, F).toHold(BASELINE_CONTENT);
    assert.deepEqual(
      world.truth().devices.find((d) => d.device === device)?.items,
      before.devices.find((d) => d.device === device)?.items,
    );
  }
  // Sync goes on from the same revision, and a second accident is put back again.
  world.deviceA.edit(F, C2);
  world.settle();
  world.expect.plainFile(F).toHold(C2);
  world.server.removePlainFile(F);
  watch(world, F);
  world.settle();
  world.owner.decide("restore-file", newest(world));
  world.settle();
  world.expect.plainFile(F).toHold(C2);
  world.expect.deviceFile("B", F).toHold(C2);
  endsClean(world);
});

test("near miss: without the restore the missing file stays away, reported and flagged", () => {
  const world = settled();
  goesMissing(world);
  world.settle();
  assert.equal(
    world.truth().server.plainFiles.some((file) => file.path === F),
    false,
  );
  assert.deepEqual(findingsAt(world.truth()), [["missing", "flagged"]]);
  endsClean(world);
});

for (const point of ["S11-owner-committed", "S5-plain-partial", "S6-plain-applied"] as const) {
  test(`FR-141: a server crash at ${point} leaves the file back after the next start`, () => {
    const world = settled();
    goesMissing(world);
    world.server.crashAt(
      point as CrashPointId,
      point === "S11-owner-committed" ? { at: { phase: "effect-performed", kind: "commit" } } : {},
    );
    world.owner.decide("restore-file", BASELINE_REVISION);
    world.settle();
    world.expect.crashReached(point);
    world.server.restart();
    world.settle();
    world.expect.plainFile(F).toHold(BASELINE_CONTENT);
    assert.deepEqual(findingsAt(world.truth()), [["missing", "resolved"]]);
    assert.equal(historyOf(world.truth(), BASELINE_FILE).length, 1);
    endsClean(world);
  });
}

test("FR-132, FR-141: a file found missing at startup is put back as well", () => {
  const world = settled();
  world.server.crash();
  world.server.removePlainFile(F);
  world.server.restart();
  world.settle();
  assert.deepEqual(findingsAt(world.truth()), [["missing", "flagged"]]);
  world.owner.decide("restore-file", BASELINE_REVISION);
  world.settle();
  world.expect.plainFile(F).toHold(BASELINE_CONTENT);
  endsClean(world);
});

test("FR-137: another file written at the path before the restore is kept, and becomes the next revision", () => {
  const world = settled();
  goesMissing(world);
  world.server.writePlainFile(F, C3);
  world.owner.decide("restore-file", BASELINE_REVISION);
  world.settle();
  world.expect.plainFile(F).toHold(C3);
  watch(world, F);
  world.settle();
  world.expect.serverFile(F).toHold(C3);
  world.expect.plainFile(F).toHold(C3);
  world.expect.deviceFile("B", F).toHold(C3);
  endsClean(world);
});

test("FR-027, FR-141: a step the disk refuses is retried until the file is back", () => {
  const world = settled();
  goesMissing(world);
  world.server.failPlainFile(1);
  world.owner.decide("restore-file", BASELINE_REVISION);
  world.settle();
  assert.deepEqual(findingsAt(world.truth()), [["missing", "flagged"]], "still reported");
  world.advance(RETRY_MS);
  world.settle();
  world.expect.plainFile(F).toHold(BASELINE_CONTENT);
  assert.deepEqual(findingsAt(world.truth()), [["missing", "resolved"]]);
  endsClean(world);
});

test("FR-045: while the plain file is missing a device's own delete is still the only delete", () => {
  const world = settled();
  goesMissing(world);
  world.owner.decide("restore-file", BASELINE_REVISION);
  world.settle();
  world.deviceB.remove(F);
  world.settle();
  assert.equal(historyOf(world.truth(), BASELINE_FILE).at(-1)?.state, "deleted");
  assert.equal(
    world.truth().server.plainFiles.some((file) => file.path === F),
    false,
  );
  endsClean(world);
});

/** A small generator of its own (mulberry32): each run is the same every time. */
function random(seed: number): (below: number) => number {
  let state = seed >>> 0;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

/** Disk changes, edits, moves, crashes and the owner's restores of the newest version, mixed. */
function mixedRun(seed: number): { readonly putBack: number; readonly violations: string[] } {
  const world = new World({ baseline: true, seed });
  world.settle();
  const next = random(seed);
  let saves = 0;
  let restores = 0;
  for (let i = 0; i < 24; i++) {
    const latest = historyOf(world.truth(), BASELINE_FILE).at(-1);
    const at = latest?.path ?? F;
    const there = world.truth().server.plainFiles.some((file) => file.path === at);
    switch (next(9)) {
      case 0:
      case 1:
        if (!there) break;
        world.server.removePlainFile(at);
        if (next(3) > 0) watch(world, at);
        break;
      case 2:
        // The owner, or another program, puts some file there.
        world.server.writePlainFile(at, next(2) === 0 ? BASELINE_CONTENT : `disk ${++saves}`);
        watch(world, at);
        break;
      case 3:
        if (latest?.state === "live") world.deviceA.edit(F, `edit ${++saves}`);
        break;
      case 4:
        world.server.crash();
        world.advance(50);
        world.server.restart();
        break;
      case 5:
        world.server.failPlainFile(1);
        break;
      default:
        world.owner.decide("restore-file", newest(world));
        restores++;
    }
    if (next(2) === 0) world.settle();
    else world.advance(next(400));
  }
  world.settle();
  // The last accident, and the owner's restore of it.
  const at = historyOf(world.truth(), BASELINE_FILE).at(-1)?.path ?? F;
  world.server.removePlainFile(at);
  watch(world, at);
  world.settle();
  world.owner.decide("restore-file", newest(world));
  world.settle();
  // Failures scripted above may still have waited for a step.
  for (let i = 0; i < 24; i++) world.advance(RETRY_MS);
  const violations = world.finish().violations.map((v) => `${v.invariant} ${v.message}`);
  const back = world.truth().server.plainFiles.some((file) => file.path === at);
  return { putBack: back ? restores + 1 : 0, violations };
}

test("FR-137, FR-141: disk changes, crashes and restores of the newest version in 60 mixed runs lose nothing", () => {
  const failed: string[] = [];
  for (let seed = 1; seed <= 60; seed++) {
    const run = mixedRun(seed);
    if (run.violations.length > 0) failed.push(`seed ${seed}: ${run.violations.join("; ")}`);
    else if (run.putBack === 0) failed.push(`seed ${seed}: the file did not come back`);
  }
  assert.deepEqual(failed, []);
});

test("the content of the put-back is the newest revision's own", () => {
  const world = settled();
  world.deviceA.edit(F, C2);
  world.settle();
  goesMissing(world);
  world.owner.decide("restore-file", newest(world));
  world.settle();
  const plain = world.truth().server.plainFiles.find((file) => file.path === F);
  assert.equal(plain?.kind === "file" ? plain.contentHash : null, contentHash(C2));
  endsClean(world);
});
