import assert from "node:assert/strict";
import { test } from "node:test";
import { deviceMachine } from "@obsidockd/device-core";
import {
  INT63_MAX,
  sha256ContentHash,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type { DeviceMachine } from "#src/driver.js";
import { checkInv2 } from "#src/invariants/convergence.js";
import { IGNORE_HISTORY_CHECK } from "#src/planted/convergence-faults.js";
import { reportedKinds, runPlantedFault } from "#src/planted/registry.js";
import { HIGH_SEQUENCE_HEAD, ProfileNotImplementedError, planProfile } from "#src/profiles.js";
import { runScripted, ScriptedRun, type ScriptedStep } from "#src/run.js";
import {
  CLONE_SPARE_DEVICE,
  RANDOM_RUN_STEP_CAP,
  runSeed,
  runSeedOnce,
  runSeedReport,
} from "#src/run-seed.js";
import {
  TWIN_CLOCK_FAULT_ID,
  TWIN_CLOCK_OFFSETS_MS,
  twinClockKind,
  twinDivergence,
} from "#src/twin.js";

const PATH = "notes/a.md" as VaultPath;

function invariantsOf(result: { readonly violations: readonly { invariant: string }[] }) {
  return result.violations.map((violation) => violation.invariant);
}

/**
 * Short runs of one seed of each profile, each a dozen or so workload actions so the tests take
 * seconds, that pass every invariant and their twin. Longer runs of most seeds do not pass yet: see
 * the T186 report for the seeds and what they found.
 */
const PASSING = [
  { seed: 2, profile: "mixed", maxActions: 20 },
  { seed: 34, profile: "crash-heavy", maxActions: 12 },
  { seed: 66, profile: "recovery", maxActions: 12 },
  { seed: 27, profile: "restore", maxActions: 12 },
  { seed: 28, profile: "high-sequence", maxActions: 20 },
  // Seeds 5 and 6 evicted a user's save the server did not hold; eviction now takes synced files.
  { seed: 5, profile: "crash-heavy", maxActions: 20 },
  { seed: 6, profile: "recovery", maxActions: 20 },
  // Seed 1 evicted a file from a running device, which no scan would ever notice.
  { seed: 1, profile: "mixed", maxActions: 20 },
  // Seed 10 kept a file at the target of its refused move after an acknowledged edit, which the
  // ledger wrongly took as the end of the refusal (owner decision B2 of 2026-11-22).
  { seed: 10, profile: "mixed", maxActions: 20 },
  // Seeds 14, 26 and 46 lost a staged or sent version to a crash or device-state-loss, and the user
  // then overwrote it while the device was down (owner decision E of 2026-11-22).
  { seed: 14, profile: "crash-heavy", maxActions: 20 },
  { seed: 26, profile: "recovery", maxActions: 10 },
  { seed: 46, profile: "recovery", maxActions: 20 },
  // Seed 38 starts 16 below 2^63 - 1. At 20 actions the workload stops short of the hold; at 21 the
  // hold begins during heal and settle, at the last sequence server-core assigns.
  { seed: 38, profile: "high-sequence", maxActions: 20 },
  { seed: 38, profile: "high-sequence", maxActions: 21 },
  // Seed 17's restarted server re-reached device C's cursor sequence in another history, and its
  // disk check committed again the plain files the rollback left behind.
  { seed: 17, profile: "restore", maxActions: 7 },
  { seed: 17, profile: "restore", maxActions: 20 },
  // Seed 10 edited a bound file inside a folder it had just excluded.
  { seed: 10, profile: "mixed", maxActions: 42 },
  // Seed 47 ended its workload with B's app suspended, and heal never brought it back.
  { seed: 47, profile: "restore", maxActions: 8 },
  // Seed 189 saved a new file inside a folder C itself excludes, which C rightly never sends.
  { seed: 189, profile: "mixed-version", maxActions: 4 },
  // Seed 170 moved a file on C into a folder A excludes; A moves its copy there and stops syncing
  // it (owner decision H of 2026-11-22).
  { seed: 170, profile: "mixed", maxActions: 10 },
  // At 20 actions C then edits it there, and A moves a file of its own into the folder (SP-115).
  { seed: 170, profile: "mixed", maxActions: 20 },
  // Seed 902: A moved a file it held into notes/, which it excludes (decision H); a restore then
  // took the server's file back out, and A's moved copy stays, unbound, where A put it.
  { seed: 902, profile: "mixed", maxActions: 9 },
  // Seed 821: B left a file moved into its excluded folder at the old path, where the server then
  // created another file (decision H moves it). Seed 622: C's own bytes of a file had left as a
  // conflict copy when C fetched the file inside its excluded folder; C invents no missing item.
  { seed: 821, profile: "mixed", maxActions: 19 },
  { seed: 622, profile: "mixed", maxActions: 15 },
  // Seeds 221 and 844 deleted a file whose create was still queued and saved a new one at its path
  // before the delete event was handled; the device sends it as an edit of the create (FR-130).
  { seed: 221, profile: "mixed", maxActions: 15 },
  { seed: 844, profile: "crash-heavy", maxActions: 20 },
  // Seed 360 bound a vanished create as missing where a pull then wrote another file.
  { seed: 360, profile: "mixed", maxActions: 20 },
  // Seed 896 lost a superseded version whose bytes the server held only on a clone's own file.
  { seed: 896, profile: "recovery", maxActions: 20 },
  // Seed 238 left a file bound unheld with its old base behind another file's refusal item.
  { seed: 238, profile: "high-sequence", maxActions: 20 },
] as const;

for (const { seed, profile, maxActions } of PASSING) {
  test(`FR-111 T186: ${profile} seed ${seed} runs setup, chaos, heal and settle, and passes every invariant and its twin`, () => {
    const report = runSeedReport({ seed, profile }, { maxActions });
    assert.deepEqual(report.result.violations, []);
    assert.equal(report.result.status, "passed");
    assert.equal(report.result.profile, profile);
    assert.equal(report.result.decisionLog, undefined);
    assert.equal(report.actionsApplied, maxActions);
    assert.deepEqual(report.unavailableFaults, []);
    assert.ok(report.result.steps > 0);
  });
}

test("FR-112 T186 SP-209: the same seed gives the same trace, final state and violations", () => {
  const options = { maxActions: 20 };
  const first = runSeedReport({ seed: 14, profile: "crash-heavy", captureTrace: true }, options);
  const second = runSeedReport({ seed: 14, profile: "crash-heavy" }, options);
  assert.equal(first.result.traceDigest, second.result.traceDigest);
  assert.equal(first.result.finalStateDigest, second.result.finalStateDigest);
  assert.equal(first.result.steps, second.result.steps);
  assert.deepEqual(first.result.violations, second.result.violations);
});

test("T186: a different seed of the same profile runs differently", () => {
  const first = runSeedOnce({ seed: 2, profile: "mixed" }, { maxActions: 12 });
  const second = runSeedOnce({ seed: 12, profile: "mixed" }, { maxActions: 12 });
  assert.notEqual(first.report.result.traceDigest, second.report.result.traceDigest);
});

test("T186: a high-sequence journal starts at 2^53 - 3, crosses the safe-integer limit, and every device catches up", () => {
  const plan = planProfile(28);
  assert.deepEqual(plan.startSequence, { kind: "head", head: HIGH_SEQUENCE_HEAD });
  const { run, report } = runSeedOnce({ seed: 28, profile: "high-sequence" }, { maxActions: 20 });
  assert.equal(report.result.status, "passed");
  assert.ok(run.head() > 2n ** 53n, `the head is ${run.head()}`);
  assert.equal(report.sequenceExhausted, false);
  for (const device of plan.devices) assert.equal(run.cursorOf(device), run.head());
});

test("T186: a seed near 2^63 ends in the sequence-exhausted hold with every device waiting, and skips heal and settle", () => {
  const seed = 38;
  const plan = planProfile(seed);
  assert.equal(plan.expectsSequenceExhausted, true);
  assert.ok(plan.startSequence.kind === "head" && plan.startSequence.head > INT63_MAX - 32n);
  const { run, report } = runSeedOnce({ seed, profile: "high-sequence" });
  assert.equal(report.sequenceExhausted, true);
  assert.ok(report.actionsApplied < 200, "the workload stops at the hold");
  for (const device of plan.devices) {
    const state = run.driver.stateOf(device) as { phase: { kind: string } };
    assert.equal(state.phase.kind, "waiting", device);
  }
  assert.deepEqual(report.result.violations, []);
  assert.equal(runSeedReport({ seed, profile: "high-sequence" }).result.status, "passed");
});

test("T186: a run of a seed near 2^63 that maxActions cuts short before the hold is not required to reach it", () => {
  const seed = 38;
  assert.equal(planProfile(seed).expectsSequenceExhausted, true);
  // At 20 actions the head reaches 2^63 - 2, the last sequence the server assigns, and nothing
  // tries to commit again, so no hold begins.
  const { run, report } = runSeedOnce({ seed, profile: "high-sequence" }, { maxActions: 20 });
  assert.equal(run.head(), INT63_MAX - 1n);
  assert.equal(report.sequenceExhausted, false);
  assert.deepEqual(
    report.result.violations.filter((v) => v.message.includes("sequence-exhausted-expected")),
    [],
  );
});

test("T186: a sequence-exhausted hold that begins during heal and settle stops them, and the run waits under it", () => {
  const seed = 38;
  // The 21st action's commit is refused after the action loop, while the run heals and settles.
  // Under the hold a device retries its push every 30 s for ever, so settle must stop at the hold.
  const { run, report } = runSeedOnce(
    { seed, profile: "high-sequence" },
    { maxActions: 21, stepCap: 20_000 },
  );
  assert.equal(report.actionsApplied, 21);
  assert.equal(run.serverTables().meta.syncHold?.reason, "sequence-exhausted");
  assert.equal(report.sequenceExhausted, true);
  // No `no-quiescence`: settle stopped at the hold, and every device was then seen waiting.
  assert.deepEqual(report.result.violations, []);
  assert.ok(report.result.steps < 20_000, `${report.result.steps} steps`);
});

test("T186: a random run that has not reached quiescence within the step cap fails with no-quiescence", () => {
  assert.equal(RANDOM_RUN_STEP_CAP, 50_000);
  const report = runSeedReport({ seed: 2, profile: "mixed" }, { maxActions: 20, stepCap: 5 });
  assert.equal(report.result.status, "failed");
  const settle = report.result.violations.find((v) => v.invariant === "no-quiescence");
  assert.ok(settle !== undefined);
  assert.match(settle.message, /after 5 steps of heal and settle \(.+\)$/);
  assert.ok(report.result.decisionLog !== undefined);
});

test("T186: runSeed refuses the scripted profile and a profile that does not exist", () => {
  assert.throws(() => runSeed({ seed: 1, profile: "scripted" }), RangeError);
  assert.throws(
    () => runSeed({ seed: 9, profile: "no-such-profile" as "mixed" }),
    ProfileNotImplementedError,
  );
});

test("T186: a profile that clones devices names a spare device for the clone, and only that profile", () => {
  assert.equal(CLONE_SPARE_DEVICE, "D");
  const recovery = runSeedOnce({ seed: 66, profile: "recovery" }, { maxActions: 12 });
  assert.deepEqual(recovery.run.devices, ["A", "B", "C", "D"]);
  const mixed = runSeedOnce({ seed: 2, profile: "mixed" }, { maxActions: 12 });
  assert.deepEqual(mixed.run.devices, ["A", "B", "C"]);
});

// The twin (INV-9).

test("INV-9 T186: each device's twin clock is ahead, behind or backwards, from its name alone", () => {
  assert.equal(TWIN_CLOCK_FAULT_ID, "twin-clock");
  assert.deepEqual(
    ["A", "B", "C"].map((device) => twinClockKind(device)),
    ["backwards", "ahead", "behind"],
  );
  assert.ok(TWIN_CLOCK_OFFSETS_MS.ahead > 0 && TWIN_CLOCK_OFFSETS_MS.behind < 0);
});

const steps: readonly ScriptedStep[] = [
  { kind: "settle" },
  { kind: "save", device: "A", path: PATH, content: utf8Encode("one"), derived: "none" },
  { kind: "settle" },
  { kind: "save", device: "B", path: PATH, content: utf8Encode("one\ntwo"), derived: "local" },
  { kind: "settle" },
];

test("INV-9 T186: a scripted run passes its twin when no outcome depends on a device clock", () => {
  const result = runScripted({ steps });
  assert.deepEqual(result.violations, []);
});

/** A device that treats a change its clock dates more than a year out as a delete. */
const CLOCK_BOUND: DeviceMachine = {
  start: (config) => deviceMachine.start(config),
  step(state, input, env) {
    const device = state as Parameters<typeof deviceMachine.step>[0];
    const year = 365 * 24 * 60 * 60 * 1000;
    if (
      input.kind === "vault-event" &&
      input.event.kind !== "rename" &&
      Math.abs(input.event.modifiedMs) > year
    ) {
      const deleted = { kind: "delete" as const, path: input.event.path, modifiedMs: 0 };
      return deviceMachine.step(device, { kind: "vault-event", event: deleted }, env);
    }
    return deviceMachine.step(device, input, env);
  },
};

test("INV-9 T186: a scripted run whose outcome depends on a device clock fails its twin", () => {
  const run = new ScriptedRun({ deviceMachine: CLOCK_BOUND, twin: true });
  for (const step of steps) run.apply(step);
  const result = run.finish();
  assert.ok(invariantsOf(result).includes("INV-9"), JSON.stringify(result.violations));
  assert.deepEqual([...new Set(invariantsOf(result))], ["INV-9"]);
  const twin = result.violations.find((violation) => violation.invariant === "INV-9");
  assert.match(twin?.message ?? "", /changed only device clocks/);
});

test("INV-9 T186: a run that turns the twin off has no twin", () => {
  const run = new ScriptedRun({ deviceMachine: CLOCK_BOUND, twin: false });
  for (const step of steps) run.apply(step);
  assert.deepEqual(run.finish().violations, []);
});

test("INV-9 T186: a step the run refused is refused again in the twin, and is no divergence", () => {
  const run = new ScriptedRun();
  for (const step of steps) run.apply(step);
  const nowhere: ScriptedStep = {
    kind: "move",
    device: "A",
    fromPath: "nowhere" as VaultPath,
    toPath: "elsewhere" as VaultPath,
    folder: true,
  };
  assert.throws(() => run.apply(nowhere), /is not a folder/);
  assert.deepEqual(run.finish().violations, []);
});

test("INV-9 T186: the divergence names the journal first, then the outcomes, then the rest", () => {
  const run = new ScriptedRun();
  for (const step of steps) run.apply(step);
  const state = run.truth();
  const text = (value: unknown): string =>
    JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v}` : v));
  assert.equal(twinDivergence(state, state, text), null);
  const lessJournal = { ...state, server: { ...state.server, journal: [] } };
  assert.match(twinDivergence(state, lessJournal, text) ?? "", /different result in the journal/);
  const lessOutcomes = { ...state, server: { ...state.server, operationRecords: [] } };
  assert.match(
    twinDivergence(state, lessOutcomes, text) ?? "",
    /different result in the operation outcomes/,
  );
  const later = { ...state, nowMs: state.nowMs + 1 };
  assert.match(twinDivergence(state, later, text) ?? "", /different result in the final state/);
});

// The heal phase (section 3).

test("T186: the heal phase pairs a stopped device again, and the content it kept reaches the server", () => {
  const run = new ScriptedRun({ twin: false });
  const token = run.tokenOf("A");
  assert.ok(token !== null);
  run.apply({ kind: "settle" });
  run.apply({ kind: "seed", target: { double: "auth" }, method: "revoke", args: [token] });
  run.apply({
    kind: "save",
    device: "A",
    path: PATH,
    content: utf8Encode("kept"),
    derived: "none",
  });
  // A stopped device never catches up, so a plain settle would not end: time passes instead.
  run.apply({ kind: "advance", ms: 30_000 });
  const stopped = run.driver.stateOf("A") as { phase: { kind: string } };
  assert.equal(stopped.phase.kind, "stopped");
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  assert.notEqual(run.tokenOf("A"), token);
  assert.deepEqual(
    run.truth(true).server.plainFiles.map((file) => file.path),
    [PATH],
  );
});

// Random-run finding 3 of T186: a rollback leaves the plain files as they were.

/**
 * Saves each text in turn on A, rolls the server back to `toHead`, and lets the restarted server
 * run its startup disk check. Time passes rather than a settle, because devices stay suspended
 * after the rollback until the owner confirms the device list (FR-083).
 */
function rolledBack(texts: readonly string[], toHead: bigint): ScriptedRun {
  const run = new ScriptedRun({ twin: false });
  run.apply({ kind: "settle" });
  texts.forEach((text, index) => {
    const derived = index === 0 ? "none" : "local";
    run.apply({ kind: "save", device: "A", path: PATH, content: utf8Encode(text), derived });
    run.apply({ kind: "settle" });
  });
  restartAfterRollback(run, toHead);
  return run;
}

function restartAfterRollback(run: ScriptedRun, toHead: bigint): void {
  run.apply({ kind: "rollback-server", toSeq: toSeq(toHead) });
  run.apply({ kind: "restart", node: "server" });
  run.apply({ kind: "advance", ms: 2_000 });
}

function serverDiskCommits(run: ScriptedRun) {
  return run.ledger.log.commits.flatMap((commit) =>
    commit.revisions.filter((revision) => revision.origin === "server-disk"),
  );
}

function g5Findings(run: ScriptedRun): string[] {
  return run.ledger.identity.findings
    .filter((finding) => finding.clause === "G5:unexplained-revision")
    .map((finding) => finding.message);
}

test("G5 T186: a plain file a rollback left behind that the journal never held is committed once by the disk check, and is explained", () => {
  const run = rolledBack(["one"], 0n);
  const hash = sha256ContentHash(utf8Encode("one"));
  const [rollback] = run.ledger.log.rollbacks;
  assert.ok(rollback !== undefined);
  assert.deepEqual(
    run.ledger.log.diskMutations.map((m) => [m.path, m.disk, m.at > rollback.at]),
    [[PATH, { kind: "file", contentHash: hash }, true]],
  );
  assert.deepEqual(
    serverDiskCommits(run).map((revision) => [revision.path, revision.contentHash]),
    [[PATH, hash]],
  );
  assert.deepEqual(g5Findings(run), []);
});

test("G5 T186: a disk change a rolled-back revision used is still on disk, and its commit after the rollback is explained", () => {
  const run = new ScriptedRun({ twin: false });
  run.apply({ kind: "settle" });
  run.apply({
    kind: "seed",
    target: { double: "server-store" },
    method: "userWrite",
    args: ["vault-1", PATH, utf8Encode("written on the server's disk")],
  });
  run.apply({
    kind: "server-origin-change",
    change: { origin: "disk-watcher", vault: "vault-1", path: PATH },
  });
  run.apply({ kind: "settle" });
  restartAfterRollback(run, 0n);
  assert.equal(serverDiskCommits(run).length, 2, "once before the rollback, once after it");
  assert.deepEqual(g5Findings(run), []);
});

test("G5 T186: a newer save a rollback left on disk is a genuine edit of the restored file, and is explained", () => {
  const run = rolledBack(["one", "one\ntwo"], 1n);
  const hash = sha256ContentHash(utf8Encode("one\ntwo"));
  assert.deepEqual(
    run.ledger.log.diskMutations.map((m) => [m.path, m.disk]),
    [[PATH, { kind: "file", contentHash: hash }]],
  );
  assert.deepEqual(
    serverDiskCommits(run).map((revision) => revision.contentHash),
    [hash],
  );
  assert.deepEqual(g5Findings(run), []);
});

test("G5 T186: content the restored journal holds for that file is no disk change, so it can explain no revision", () => {
  // The disk holds "one", the content of the file's first revision, which the copy at head 2 keeps:
  // a restored old copy, which must never become a revision.
  const run = rolledBack(["one", "one\ntwo", "one"], 2n);
  assert.deepEqual(run.ledger.log.diskMutations, []);
  assert.deepEqual(serverDiskCommits(run), []);
});

// Seed 17, defect A: a rollback whose restarted server re-reaches the device's cursor sequence.

test("FR-057 T186: a device whose cursor is at the head's sequence in another history is behind until its pull finds the restore", () => {
  // Seed 17 (restore) at 7 actions: after a rollback to 0 and a restart that reuses the lost
  // sequences, the disk check commits the two plain files again at seq 1 and 2, so the head is 2
  // again with another check. C, at seq 2 with the old check, never sent anything.
  const { run, report } = runSeedOnce({ seed: 17, profile: "restore" }, { maxActions: 7 });
  assert.equal(run.head(), 2n);
  assert.equal(run.cursorOf("C"), 2n);
  assert.ok(
    run.ledger.log.reconcileFinishes.some((event) => event.device === "C"),
    "C's pull found the restore and C reconciled",
  );
  assert.deepEqual(
    report.result.violations.filter((v) => v.invariant === "INV-1").map((v) => v.message),
    [],
  );
});

test("FR-057 T186: once a pull page answers a device in another history, it is no longer behind, and INV-1 judges it", () => {
  // The planted server ignores the history check, so it answers the devices' pulls with pages and
  // they never learn of the restore. Waiting for them for ever would end the run as no-quiescence.
  const result = runPlantedFault(IGNORE_HISTORY_CHECK);
  assert.deepEqual(reportedKinds(result), ["INV-1"]);
  assert.ok(result.steps < 5_000, `${result.steps} steps`);
  assert.ok(result.violations.every((v) => v.invariant !== "no-quiescence"));
});

// Seed 17, defect B: the disk check's commit of a plain file a rollback left behind.

function rollbackHolderFindings(run: ScriptedRun): string[] {
  return checkInv2(run.truth(true), run.ledger)
    .filter((finding) => finding.clause === "rollback-holder")
    .map((finding) => finding.message);
}

test("INV-2 T186: the disk check's commit of a removed file's bytes at its path continues that file, so its holder's bytes are on the server", () => {
  const run = rolledBack(["one"], 0n);
  const [rollback] = run.ledger.log.rollbacks;
  assert.ok(rollback !== undefined);
  const removed = run.ledger.revision(rollback.removedRevisions[0] as never);
  assert.ok(removed !== null);
  const [left] = run.ledger.log.diskMutations;
  assert.equal(left?.continues, removed.file);
  const [commit] = serverDiskCommits(run);
  assert.ok(commit !== undefined && commit.file !== removed.file, "a new server file");
  const logical = run.ledger.identity.linkOf(removed.file);
  assert.ok(logical !== null);
  assert.ok(run.ledger.identity.familyOf(logical).has(commit.file));
  assert.deepEqual(rollbackHolderFindings(run), []);
});

test("INV-2 T186: near miss: other bytes left on disk at that path continue nothing, and the holder's bytes are lost", () => {
  const run = new ScriptedRun({ twin: false });
  run.apply({ kind: "settle" });
  run.apply({ kind: "save", device: "A", path: PATH, content: utf8Encode("one"), derived: "none" });
  run.apply({ kind: "settle" });
  // The disk changes under the server, which does not notice before the rollback.
  run.apply({
    kind: "seed",
    target: { double: "server-store" },
    method: "userWrite",
    args: ["vault-1", PATH, utf8Encode("other bytes on the server's disk")],
  });
  restartAfterRollback(run, 0n);
  assert.ok(run.ledger.log.diskMutations.every((m) => m.continues === undefined));
  assert.equal(serverDiskCommits(run).length, 1);
  assert.equal(rollbackHolderFindings(run).length, 1);
});

/**
 * The seed 10 livelock (T186 finding 2), reduced to two devices and no faults. A and B each move a
 * file of their own to `archive/a.md` at once. The server commits one move, A's here, and refuses
 * B's as `path-collision`, so B keeps its file there as a blocked item (FR-044). B then pulls A's
 * move, whose target its kept file occupies (rule 2a, FR-050), and fetches A's file's current
 * revision, which cannot be written there either. B used to fetch it again at once, for ever.
 */
const T186_F = "notes/a.md" as VaultPath;
const T186_D = "daily/a.md" as VaultPath;
const T186_T = "archive/a.md" as VaultPath;
const T186_CONTENT = { F: utf8Encode("F one\n"), D: utf8Encode("D one\n") };

/**
 * Which device's move the server committed. The two moves race, so the order depends on timing
 * the test does not fix; the case is symmetric, with F and D swapping places. `loser` is the device
 * whose move was refused, which keeps its own file at T and cannot take the winner's file there.
 */
interface T186Roles {
  readonly loser: "A" | "B";
  /** The winner's file: its old path and content. */
  readonly moved: { readonly path: VaultPath; readonly content: Uint8Array };
  /** The loser's file, kept at T. */
  readonly kept: { readonly path: VaultPath; readonly content: Uint8Array };
}

function t186Roles(run: ScriptedRun): T186Roles {
  const a = { path: T186_F, content: T186_CONTENT.F };
  const b = { path: T186_D, content: T186_CONTENT.D };
  const refused = (device: string) =>
    run
      .truth()
      .devices.find((d) => d.device === device)
      ?.items.some(
        (item) => item.kind === "blocked" && item.path === T186_T && item.targetPath === null,
      ) === true;
  return refused("A") ? { loser: "A", moved: b, kept: a } : { loser: "B", moved: a, kept: b };
}

/** The seed 10 setup: one device's move to T is committed and the other's is refused. */
function t186Run(): ScriptedRun {
  const run = new ScriptedRun({ quiescenceStepCap: 5_000, twin: false });
  const content = T186_CONTENT;
  run.apply({ kind: "save", device: "A", path: T186_F, content: content.F, derived: "none" });
  run.apply({ kind: "save", device: "B", path: T186_D, content: content.D, derived: "none" });
  run.apply({ kind: "settle" });
  run.apply({ kind: "move", device: "A", fromPath: T186_F, toPath: T186_T });
  run.apply({ kind: "move", device: "B", fromPath: T186_D, toPath: T186_T });
  return run;
}

test("T186 finding 2, rule 2a: a fetch whose target a kept local file holds waits for the next pull, and the run settles", () => {
  const run = t186Run();
  const result = run.finish();
  assert.ok(
    !invariantsOf(result).includes("no-quiescence"),
    JSON.stringify(result.violations.map((violation) => violation.message)),
  );
  // Owner decision of 2026-11-22: the loser reports F's own blocked item, so every invariant holds.
  assert.deepEqual(
    result.violations.map((violation) => violation.message),
    [],
  );
  const { loser, moved, kept } = t186Roles(run);
  const b = run.truth().devices.find((device) => device.device === loser);
  const at = (path: VaultPath) => b?.files.find((file) => file.path === path)?.contentHash;
  assert.equal(at(T186_T), sha256ContentHash(kept.content), "the kept file is never overwritten");
  assert.equal(
    at(moved.path),
    sha256ContentHash(moved.content),
    "the winner's file stays at its old path on the loser",
  );
  assert.ok(
    b?.items.some((item) => item.kind === "blocked" && item.path === T186_T),
    "the loser reports its refused move as a blocked item (FR-044)",
  );
  const fileF = b?.bindings.find((binding) => binding.path === moved.path)?.file;
  assert.ok(fileF !== undefined);
  assert.deepEqual(
    b?.items.filter((item) => item.file === fileF),
    [{ kind: "blocked", path: moved.path, file: fileF, contentHash: null, targetPath: T186_T }],
    "the loser reports F's own blocked item at F's local path, naming the occupied path (FR-049)",
  );
});

for (const clear of ["move", "delete"] as const) {
  test(`T186 finding 2, rule 2a: once the user ${clear}s the kept file, F's item clears and F takes its path`, () => {
    const run = t186Run();
    run.apply({ kind: "settle" });
    const { loser, moved, kept } = t186Roles(run);
    if (clear === "move") {
      run.apply({
        kind: "move",
        device: loser,
        fromPath: T186_T,
        toPath: "other/a.md" as VaultPath,
      });
    } else {
      run.apply({ kind: "delete", device: loser, path: T186_T });
    }
    const result = run.finish();
    assert.deepEqual(
      result.violations.map((violation) => violation.message),
      [],
    );
    const b = run.truth().devices.find((device) => device.device === loser);
    const fileF = b?.bindings.find((binding) => binding.path === T186_T)?.file;
    assert.ok(fileF !== undefined, "F is bound at T on the loser");
    const at = (path: VaultPath) => b?.files.find((file) => file.path === path)?.contentHash;
    assert.equal(at(T186_T), sha256ContentHash(moved.content), "F holds the server's content at T");
    assert.equal(at(moved.path), undefined, "nothing is left at F's old path");
    assert.deepEqual(
      b?.items.filter((item) => item.file === fileF),
      [],
      "F's item is cleared",
    );
    if (clear === "move") {
      assert.equal(at("other/a.md" as VaultPath), sha256ContentHash(kept.content), "D is kept");
    }
    // FR-044, data-model 3.5: D's own item clears once the server acknowledges the user's fix.
    assert.deepEqual(b?.items, [], "no blocked item is left on the loser");
  });
}

test("T186 finding 2, FR-044: once the user deletes the kept file and F takes its path, an edit of F there is sent", () => {
  const run = t186Run();
  run.apply({ kind: "settle" });
  const { loser, moved } = t186Roles(run);
  run.apply({ kind: "delete", device: loser, path: T186_T });
  run.apply({ kind: "settle" });
  const fileF = run
    .truth()
    .devices.find((device) => device.device === loser)
    ?.bindings.find((binding) => binding.path === T186_T)?.file;
  assert.ok(fileF !== undefined, "F is bound at T on the loser");
  const edited = new Uint8Array([...moved.content, ...utf8Encode("F two from the loser\n")]);
  run.apply({ kind: "save", device: loser, path: T186_T, content: edited, derived: "local" });
  const result = run.finish();
  assert.deepEqual(
    result.violations.map((violation) => violation.message),
    [],
  );
  const b = run.truth().devices.find((device) => device.device === loser);
  assert.deepEqual(b?.items, [], "the loser keeps no blocked item once D's delete is acknowledged");
  const latest = run
    .truth()
    .server.revisions.filter((revision) => revision.file === fileF)
    .sort((x, y) => Number(x.ordinal) - Number(y.ordinal))
    .at(-1);
  assert.equal(latest?.contentHash, sha256ContentHash(edited), "the server holds B's edit of F");
  assert.equal(latest?.path, T186_T);
});

// Seed 485 (crash-heavy) at 12 actions: a web create commits and the server crashes before its
// plain-file write; while it is down the disk at that path changes. At startup the write fails
// `disk-changed`, the disk check preserves the disk's bytes as a conflict copy (FR-137), and only
// the `plain-file-retry` timer, a minute later, can apply the write. Settle waits for that retry,
// a deferred outcome, so the plain files end equal to the journal.
test("settle waits for the server's plain-file retry of a change no scripted failure explains", () => {
  const { run, report } = runSeedOnce({ seed: 485, profile: "crash-heavy" }, { maxActions: 12 });
  assert.deepEqual(invariantsOf(report.result), []);
  const pending = [...run.serverTables().pending.values()].filter((c) => c.state === "pending");
  assert.deepEqual(pending, [], "the retried write applied");
});
