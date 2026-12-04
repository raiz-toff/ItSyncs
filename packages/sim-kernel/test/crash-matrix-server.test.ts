import assert from "node:assert/strict";
import { test } from "node:test";
import {
  casesOf,
  dryRun,
  MATRIX_FIXTURES,
  type MatrixFixture,
  type MatrixResult,
  runCrashMatrix,
} from "#src/crash-matrix.js";
import type { CrashPointId } from "#src/crash-points.js";

/**
 * T188: the server and startup crash points of the matrix (FR-110). Each test runs a small slice,
 * filtered by fixture and group and with no second crash, so the unit suite stays fast; the full
 * matrix runs from the command line (`sim matrix`).
 */

function fixture(name: string): MatrixFixture {
  const found = MATRIX_FIXTURES.find((candidate) => candidate.name === name);
  assert.ok(found !== undefined, `the matrix has a fixture named ${name}`);
  return found;
}

function failuresOf(result: MatrixResult): string {
  return result.failures
    .map((failure) => {
      const { crash, fixture: name, recheckCommit } = failure.case;
      const what = crash === null ? `recheck of commit ${recheckCommit}` : crash.note;
      return `${name}: ${what}\n  ${failure.problems.join("\n  ")}`;
    })
    .join("\n");
}

function assertReached(result: MatrixResult, points: readonly CrashPointId[]): void {
  for (const point of points) {
    assert.ok(result.reached[point] > 0, `${point} was reached`);
  }
}

const slice = (fixtures: readonly string[], groups: MatrixResult["groups"]) =>
  runCrashMatrix({ fixtures, groups, secondCrash: false });

test("a dry run is the run with no crash, and it records the operation's boundaries", () => {
  const dry = dryRun(fixture("edit"));
  assert.equal(dry.result.status, "passed");
  assert.ok(dry.boundaries.length > 0);
  assert.ok(dry.baseline.serverCommits > 0, "the edit reached the server's commits");
  for (const boundary of dry.boundaries) {
    assert.ok(boundary.occurrence >= 1);
  }
});

test("the dry run of an edit is crossed with every server point a push reaches", () => {
  const cases = casesOf(dryRun(fixture("edit")), { recheck: true });
  const points = new Set(cases.flatMap((matrixCase) => matrixCase.crash?.point ?? []));
  for (const point of [
    "S1-received",
    "S3-commit-unflushed",
    "S4-committed",
    "S5-plain-partial",
    "S6-plain-applied",
    "S7-sent",
    "S9-accepted",
  ] as const) {
    assert.ok(points.has(point), `the edit's cases include ${point}`);
  }
  assert.ok(
    cases.some((matrixCase) => matrixCase.row === "commit-recheck"),
    "the edit's commit is rechecked",
  );
  // Each case arms one occurrence of one boundary, never the same one twice. P2 inside a write runs
  // twice by design, once plain and once torn, so the torn prefix is part of the key.
  const keys = cases.flatMap((matrixCase) =>
    matrixCase.crash === null
      ? []
      : [
          `${matrixCase.crash.node} ${matrixCase.crash.at.phase} ${matrixCase.crash.at.kind} ${matrixCase.crash.at.occurrence} ${matrixCase.crash.tornPrefix ?? ""}`,
        ],
  );
  assert.equal(new Set(keys).size, keys.length);
});

test("an edit survives a server crash at every point of its push, and its commit recheck", () => {
  const result = slice(["edit"], ["S"]);
  assert.equal(result.status, "passed", failuresOf(result));
  assertReached(result, [
    "S1-received",
    "S2-content-stored",
    "S3-commit-unflushed",
    "S4-committed",
    "S5-plain-partial",
    "S6-plain-applied",
    "S7-sent",
    "S9-accepted",
  ]);
  assert.ok((result.rows["commit-recheck"] ?? 0) > 0, "the commit recheck ran");
  assert.ok((result.rows.transfer ?? 0) > 0, "the upload's transfer steps crashed too");
  assert.equal(result.unfiltered, false);
});

test("a delete and a move survive a server crash at each of their points", () => {
  const result = slice(["delete", "move"], ["S"]);
  assert.equal(result.status, "passed", failuresOf(result));
  assertReached(result, ["S1-received", "S3-commit-unflushed", "S4-committed", "S7-sent"]);
});

test("a three-operation push crashes between its operations (S8)", () => {
  const result = slice(["multi-operation-push"], ["S"]);
  assert.equal(result.status, "passed", failuresOf(result));
  assertReached(result, ["S8-between-ops"]);
  assert.ok((result.rows["multi-operation-push"] ?? 0) >= 2, "S8 after each operation but last");
});

test("a folder move crashes after each plain-file step", () => {
  const result = slice(["folder-move"], ["S"]);
  assert.equal(result.status, "passed", failuresOf(result));
  assert.ok(result.reached["S5-plain-partial"] >= 3, "inside each of the 3 members' steps");
  assert.ok(result.reached["S6-plain-applied"] >= 3, "after each of the 3 members' steps");
});

test("a cold-start begin crashes between the lineage commit, bind-lineage and send (S10)", () => {
  const result = slice(["reconcile-offer"], ["S"]);
  assert.equal(result.status, "passed", failuresOf(result));
  assert.ok(result.reached["S10-lineage-issued"] >= 2, "after the commit and after bind-lineage");
  assert.ok((result.rows.lineage ?? 0) >= 2);
});

test("owner actions and web changes crash after their commits (S11, other server commits)", () => {
  const result = slice(
    ["owner-restore-file", "server-origin-edit", "server-origin-move", "server-origin-delete"],
    ["S"],
  );
  assert.equal(result.status, "passed", failuresOf(result));
  assertReached(result, ["S11-owner-committed", "S4-committed"]);
  assert.ok((result.rows["other-server-commit"] ?? 0) > 0);
});

test("held deletes, hold Accept and Restore, stale deletes and revivals crash at their commits", () => {
  const result = slice(
    ["delete-held", "hold-accept", "hold-restore", "delete-stale", "revived"],
    ["S"],
  );
  assert.equal(result.status, "passed", failuresOf(result));
  assertReached(result, ["S3-commit-unflushed", "S4-committed", "S11-owner-committed"]);
  assert.ok(result.reached["S11-owner-committed"] >= 2, "hold Accept and hold Restore");
  assert.ok((result.rows["other-server-commit"] ?? 0) > 0);
});

test("adopting a volume crashes before startup goes on from step 2, and at each later step", () => {
  const result = slice(["adopt-volume"], ["B", "S"]);
  assert.equal(result.status, "passed", failuresOf(result));
  assertReached(result, ["S11-owner-committed", "B1-start-epoch", "B3-start-gap"]);
});

test("startup crashes after each startup step: epoch, pending steps, gap commit, disk finding", () => {
  const result = slice(["startup", "startup-pending", "startup-disk"], ["B"]);
  assert.equal(result.status, "passed", failuresOf(result));
  assertReached(result, ["B1-start-epoch", "B2-start-pending", "B3-start-gap", "B4-start-disk"]);
  assert.ok(result.reached["B2-start-pending"] >= 3, "after each of the 3 pending steps");
});

test("leaving a hold crashes between the confirm-restore commit and accept-journal, and after", () => {
  const result = slice(["leaving-hold"], ["B", "S"]);
  assert.equal(result.status, "passed", failuresOf(result));
  assert.ok((result.rows["leaving-hold"] ?? 0) > 0, "startup steps on the way out of the hold");
  assertReached(result, ["S11-owner-committed", "B3-start-gap"]);
});

test("a change that never lands after a crash is reported with its point and a schedule", () => {
  // A web delete the server never answered is not retried, so it may never happen. Without the
  // fixture's `unretried`, the matrix must call that a lost change.
  const { name, operation, groups, setup, action, edits, compare } =
    fixture("server-origin-delete");
  const strict: MatrixFixture = { name, operation, groups, setup, action, edits, compare };
  const result = runCrashMatrix({
    fixtureSet: [strict],
    points: ["S3-commit-unflushed"],
    secondCrash: false,
  });
  assert.equal(result.status, "failed");
  const failure = result.failures[0];
  assert.ok(failure !== undefined);
  assert.equal(failure.case.crash?.point, "S3-commit-unflushed");
  assert.ok(
    failure.problems.some((problem) => problem.includes("live files differ")),
    failure.problems.join("\n"),
  );
  assert.ok(
    failure.schedule.steps.some((step) => step.kind === "arm-crash"),
    "the schedule repeats the case",
  );
});

test("a filtered run checks only what it ran, so unreached points do not fail it", () => {
  const result = runCrashMatrix({
    fixtures: ["startup"],
    groups: ["B"],
    secondCrash: false,
  });
  assert.equal(result.status, "passed", failuresOf(result));
  assert.equal(result.unfiltered, false);
  assert.ok(result.unreached.includes("B2-start-pending"), "plain restart has no pending step");
  assert.deepEqual(result.groups, ["B"]);
});
