import assert from "node:assert/strict";
import { test } from "node:test";
import {
  casesOf,
  classifyBoundaries,
  dryRun,
  MATRIX_FIXTURES,
  type MatrixFixture,
  type MatrixResult,
  runCrashMatrix,
  TORN_PREFIX,
} from "#src/crash-matrix.js";

/**
 * T207: the whole-vault restore and undo row of the matrix (V1 to V3, before the undo point flushes,
 * inside an undo's conflict-copy commit, at the finish commit) and the torn-write run of P2 (FR-110,
 * contract `simulation-kernel.md` section 4). Each test runs a small slice; the full matrix runs from
 * the command line (`sim matrix`).
 */

function failuresOf(result: MatrixResult): string {
  return result.failures
    .map((failure) => {
      const { crash, second, fixture, recheckCommit } = failure.case;
      const what = [crash?.note, second?.note, recheckCommit === null ? undefined : "recheck"]
        .filter((note) => note !== undefined)
        .join(" || ");
      return `${fixture}: ${what}\n  ${failure.problems.join("\n  ")}`;
    })
    .join("\n");
}

function fixture(name: string): MatrixFixture {
  const found = MATRIX_FIXTURES.find((entry) => entry.name === name);
  assert.ok(found !== undefined, `fixture ${name}`);
  return found;
}

test("the restore's boundaries name V1, V2 between files, and the commits before they flush", () => {
  const dry = dryRun(fixture("vault-restore"));
  assert.equal(dry.result.status, "passed");
  const labels = classifyBoundaries(dry.fixture, dry.boundaries);
  const notes = labels.map((entry) => `${entry.point} ${entry.note}`);
  assert.ok(labels.every((entry) => entry.row === "vault-job"));
  assert.equal(labels.filter((entry) => entry.point === "V1-undo-point").length, 1);
  assert.ok(
    notes.some((note) => note.startsWith("S3-commit-unflushed the undo point and restore job")),
    "before the undo point flushes",
  );
  assert.ok(
    notes.some((note) => note.startsWith("S3-commit-unflushed the finish commit")),
    "before the finish commit flushes",
  );
  // Three changed files and one listed file: each file's commit, each plain step, the finish.
  const between = labels.filter((entry) => entry.point === "V2-between-restore-files");
  assert.ok(between.length >= 5, `${between.length} V2 boundaries`);
  assert.equal(dry.baseline.end.jobs.length, 1);
  assert.equal(dry.baseline.end.jobs[0]?.state, "finished");
  assert.equal(dry.baseline.end.jobs[0]?.listed.length, 1, "the file created later is listed");
});

test("the undo's boundaries name V3 and a crash inside its conflict-copy commit", () => {
  const dry = dryRun(fixture("vault-undo"));
  assert.equal(dry.result.status, "passed");
  const labels = classifyBoundaries(dry.fixture, dry.boundaries);
  assert.ok(
    labels.some((entry) => entry.note.startsWith("inside the undo's conflict-copy commit")),
  );
  assert.ok(labels.filter((entry) => entry.point === "V3-between-undo-files").length >= 4);
  assert.ok(
    !labels.some((entry) => entry.point === "V1-undo-point"),
    "an undo makes no undo point",
  );
});

test("a restore crashed at V1 and between every two files finishes as the run with no crash", () => {
  const result = runCrashMatrix({
    fixtures: ["vault-restore"],
    points: ["V1-undo-point", "V2-between-restore-files"],
    secondCrash: false,
  });
  assert.equal(result.status, "passed", failuresOf(result));
  assert.equal(result.reached["V1-undo-point"], 1);
  assert.ok(result.reached["V2-between-restore-files"] >= 5);
});

test("an undo crashed between files, inside its copy commit and at its finish, matches no crash", () => {
  const result = runCrashMatrix({
    fixtures: ["vault-undo"],
    groups: ["V"],
    secondCrash: false,
    recheck: false,
  });
  assert.equal(result.status, "passed", failuresOf(result));
  assert.ok(result.reached["V3-between-undo-files"] >= 4);
  assert.ok(result.reached["S3-commit-unflushed"] >= 3, "the job, copy and finish commits");
  assert.equal(result.rows["vault-job"], result.cases);
});

test("a crash before the undo point flushed loses the owner's action and changes nothing", () => {
  const dry = dryRun(fixture("vault-restore"));
  const before = casesOf(dry, { recheck: false }).filter(
    (entry) => entry.crash?.note.startsWith("the undo point and restore job not flushed") === true,
  );
  assert.equal(before.length, 1);
  const result = runCrashMatrix({
    fixtures: ["vault-restore"],
    points: ["S3-commit-unflushed"],
    secondCrash: false,
    recheck: false,
  });
  assert.equal(result.status, "passed", failuresOf(result));
  assert.ok(result.reached["S3-commit-unflushed"] >= 2, "before the job and before the finish");
});

test("a second crash at every startup step after a crash between restore files loses nothing", () => {
  const result = runCrashMatrix({
    fixtures: ["vault-restore"],
    points: ["V1-undo-point"],
    secondCrash: true,
  });
  assert.equal(result.status, "passed", failuresOf(result));
  assert.ok(result.secondCrashes > 0);
});

test("a commit recheck of each file of a whole-vault job decides again with nothing doubled", () => {
  const result = runCrashMatrix({ fixtures: ["vault-undo"], groups: ["V"], secondCrash: false });
  const rechecks = result.rows["commit-recheck"] ?? 0;
  assert.ok(rechecks >= 3, `${rechecks} rechecks`);
  assert.equal(result.status, "passed", failuresOf(result));
});

test("P2 inside a write runs twice: with the write not started and with a torn prefix", () => {
  const dry = dryRun(fixture("edit"));
  const p2 = casesOf(dry, { recheck: false }).filter(
    (entry) => entry.crash?.point === "P2-inside-intent",
  );
  const torn = p2.filter((entry) => entry.crash?.tornPrefix === TORN_PREFIX);
  assert.ok(torn.length > 0, "a torn run exists");
  assert.equal(p2.length, 2 * torn.length, "each write once plain and once torn");
});

test("a torn write leaves its prefix only as a conflict copy, and the edit is still applied", () => {
  const result = runCrashMatrix({
    fixtures: ["edit", "merge", "folder-move"],
    points: ["P2-inside-intent"],
    secondCrash: false,
  });
  assert.equal(result.status, "passed", failuresOf(result));
  assert.ok(result.reached["P2-inside-intent"] >= 4);
});

test("a torn write of a file the device did not hold yet leaves its prefix only as a copy", () => {
  const dry = dryRun(fixture("create"));
  const torn = casesOf(dry, { recheck: false }).filter(
    (entry) => entry.crash?.tornPrefix === TORN_PREFIX,
  );
  assert.ok(torn.length > 0, "the create's pulled write has a torn run");
  const result = runCrashMatrix({ fixtures: ["create"], points: ["P2-inside-intent"] });
  assert.equal(result.status, "passed", failuresOf(result));
  assert.ok(result.secondCrashes > 0, "a second crash while recovering from the torn write");
});
