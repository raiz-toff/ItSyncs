import assert from "node:assert/strict";
import { test } from "node:test";
import { MATRIX_FIXTURES, type MatrixResult, runCrashMatrix } from "#src/crash-matrix.js";
import { CRASH_POINT_IDS, type CrashPointId, crashPointsInGroup } from "#src/crash-points.js";

/**
 * T189: the device, pull and cold-start crash points, the second crash at every recovery step, and
 * the reachability failure of an unfiltered run (FR-110). Each test runs a small slice, so the unit
 * suite stays fast; the full matrix runs from the command line (`sim matrix`).
 */

function failuresOf(result: MatrixResult): string {
  return result.failures
    .map((failure) => {
      const { crash, second, fixture } = failure.case;
      const what = [crash?.note, second?.note].filter((note) => note !== undefined).join(" || ");
      return `${fixture}: ${what}\n  ${failure.problems.join("\n  ")}`;
    })
    .join("\n");
}

function assertReached(result: MatrixResult, points: readonly CrashPointId[]): void {
  for (const point of points) {
    assert.ok(result.reached[point] > 0, `${point} was reached`);
  }
}

test("a device crash at every point of its queue loses and duplicates no edit (D1 to D6)", () => {
  const result = runCrashMatrix({
    fixtures: ["create", "edit"],
    groups: ["D"],
    secondCrash: false,
  });
  assert.equal(result.status, "passed", failuresOf(result));
  assertReached(
    result,
    crashPointsInGroup("D").map((point) => point.id as CrashPointId),
  );
  assert.ok((result.rows["device-queue"] ?? 0) > 0);
});

test("D1 to D6 are crossed with every operation kind a device queues", () => {
  const result = runCrashMatrix({
    fixtures: ["delete", "move", "folder-move", "merge", "conflict-copy"],
    groups: ["D"],
    points: ["D2-recorded", "D4-sent", "D6-recorded-result"],
    secondCrash: false,
  });
  assert.equal(result.status, "passed", failuresOf(result));
  assert.ok(result.reached["D2-recorded"] >= 5, "an operation recorded for each kind");
  assert.ok(result.reached["D6-recorded-result"] >= 5, "a result recorded for each kind");
});

test("a pull crashes between entries, inside a write, before the cursor and between members", () => {
  const result = runCrashMatrix({
    fixtures: ["multi-operation-push", "folder-move", "folder-move-swap", "folder-move-chain"],
    groups: ["P"],
    secondCrash: false,
  });
  assert.equal(result.status, "passed", failuresOf(result));
  assertReached(result, [
    "P1-between-entries",
    "P2-inside-intent",
    "P3-before-cursor",
    "P4-between-members",
  ]);
  assert.ok(result.reached["P4-between-members"] >= 4, "the plain, swap and chain moves page");
});

test("a cold-start reconcile crashes at each of its steps (C1, C2, C4 to C6)", () => {
  const result = runCrashMatrix({
    fixtures: ["reconcile-offer"],
    groups: ["C"],
    secondCrash: false,
  });
  assert.equal(result.status, "passed", failuresOf(result));
  assertReached(result, [
    "C1-id-recorded",
    "C2-begin-received",
    "C4-between-offers",
    "C5-before-replace",
    "C6-before-finish",
  ]);
});

test("a cold start of more files than one manifest page crashes between the pages (C3)", () => {
  const result = runCrashMatrix({
    fixtures: ["cold-start-pages"],
    groups: ["C"],
    secondCrash: false,
  });
  assert.equal(result.status, "passed", failuresOf(result));
  assertReached(result, ["C3-mid-manifest"]);
});

test("a second crash at every recovery step of a device crash still loses nothing", () => {
  const result = runCrashMatrix({
    fixtures: ["create"],
    points: ["D2-recorded", "D6-recorded-result"],
    secondCrash: true,
  });
  assert.equal(result.status, "passed", failuresOf(result));
  assert.ok(result.secondCrashes > 0, "the device's recovery steps were crashed again");
  const firsts = result.reached["D2-recorded"] + result.reached["D6-recorded-result"];
  assert.equal(result.cases, firsts + result.secondCrashes, "first crashes are counted alone");
});

test("a second crash at every startup step of a server crash, each pending step included", () => {
  const result = runCrashMatrix({
    fixtures: ["folder-move"],
    points: ["S4-committed"],
    secondCrash: true,
  });
  assert.equal(result.status, "passed", failuresOf(result));
  // Startup after S4 applies the three pending member steps, each a recovery step of its own.
  assert.ok(result.secondCrashes >= 3, `${result.secondCrashes} second crashes`);
});

test("a run with no filter fails when a catalogue ID is never reached", () => {
  const startup = MATRIX_FIXTURES.find((fixture) => fixture.name === "startup");
  assert.ok(startup !== undefined);
  const result = runCrashMatrix({ fixtureSet: [startup], secondCrash: false, recheck: false });
  assert.equal(result.unfiltered, true);
  assert.deepEqual(result.failures, [], "every case it ran passed");
  assert.equal(result.status, "failed", "yet points were never reached");
  assert.ok(result.unreached.includes("D1-staged"));
  assert.ok(result.unreached.includes("C3-mid-manifest"));
  assert.equal(
    result.unreached.length,
    CRASH_POINT_IDS.filter((id) => result.reached[id] === 0).length,
  );
});

test("the same slice filtered by groups passes, because only the unfiltered run checks reach", () => {
  const result = runCrashMatrix({
    fixtures: ["startup"],
    groups: ["B"],
    secondCrash: false,
    recheck: false,
  });
  assert.equal(result.unfiltered, false);
  assert.equal(result.status, "passed", failuresOf(result));
});
