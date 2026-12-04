/**
 * T084: the spec's baseline, seeded through the real chain, position and revision code, so that the
 * starting state passes Table R checks 4a and 4b for real.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canonicalJournalEntry,
  type JournalEntry,
  type Seq,
  sha256,
  toSafeCount,
  toSeq,
} from "@obsidockd/protocol";
import {
  chainCheck,
  genesis,
  verifyEpoch,
  verifyLineage,
  verifyPosition,
} from "@obsidockd/server-core/journal";
import { runScripted, ScriptedRun } from "@obsidockd/sim-kernel";
import {
  BASELINE_CONTENT,
  BASELINE_EPOCH,
  BASELINE_FILE,
  BASELINE_HEAD,
  BASELINE_PATH,
  BASELINE_REVISION,
  seedBaseline,
} from "#src/baseline.js";
import { contentHash, World } from "#src/world.js";

const C2 = "content two";
const C3 = "content three";

function baselineWorld(seed?: number): World {
  return new World({ baseline: true, ...(seed === undefined ? {} : { seed }) });
}

/** The journal entries the server would serve after `after`, read from its durable store. */
function entriesAfter(world: World, after: bigint): readonly JournalEntry[] {
  return world.run.serverStore.readPage({
    vault: world.run.serverStore.loadBoot().vaults[0]?.vaultId ?? "vault-1",
    after: toSeq(after),
    memberOffset: null,
    pageSize: toSafeCount(100),
  }).entries;
}

/** The history check at each sequence, recomputed from the served entries alone. */
function recomputedChecks(world: World): Map<Seq, string> {
  const checks = new Map<Seq, string>();
  let check = genesis("vault-1");
  for (const entry of entriesAfter(world, 0n)) {
    check = chainCheck(check, entry.seq, sha256(canonicalJournalEntry(entry)));
    checks.set(entry.seq, check);
  }
  return checks;
}

test("the baseline is E1, head 100, F1 at R1 holding C1 on the server and on both devices", () => {
  const world = baselineWorld();
  const { baseline } = world;
  assert.ok(baseline !== null);
  assert.equal(baseline.epoch, BASELINE_EPOCH);
  assert.equal(baseline.head, 100n);
  assert.equal(baseline.path, "notes/a.md");
  assert.equal(baseline.content, BASELINE_CONTENT);
  assert.deepEqual(baseline.devices, ["A", "B"]);

  const truth = world.truth();
  assert.equal(truth.server.currentEpoch, BASELINE_EPOCH);
  assert.deepEqual(
    truth.server.journal.map((entry) => [entry.seq, entry.kind, entry.epoch]),
    [[100n, "create", BASELINE_EPOCH]],
  );
  assert.deepEqual(
    truth.server.revisions.map((revision) => [
      revision.revisionId,
      revision.file,
      revision.ordinal,
      revision.path,
      revision.state,
      revision.contentHash,
    ]),
    [[BASELINE_REVISION, BASELINE_FILE, 1, BASELINE_PATH, "live", contentHash(BASELINE_CONTENT)]],
  );
  assert.deepEqual(truth.server.operationRecords, [
    { operationId: baseline.operation, outcome: "committed", revision: BASELINE_REVISION },
  ]);
  world.settle();
  world.expect.head().toBe(100n);
  world.expect.serverFile(BASELINE_PATH).toHold(BASELINE_CONTENT);
  world.expect.plainFile(BASELINE_PATH).toHold(BASELINE_CONTENT);
  for (const device of ["A", "B"]) {
    world.expect.deviceFile(device, BASELINE_PATH).toHold(BASELINE_CONTENT);
    world.expect.cursor(device).toBe(100n);
    world.expect.queue(device).toHaveLength(0);
  }

  // The vault's next sequence is 101: no restart gap was applied to it.
  const vault = world.run.serverStore.loadBoot().vaults[0];
  assert.equal(vault?.head, 100n);
  assert.equal(vault?.nextSeq, 101n);
  assert.equal(vault?.entryCount, 1);
  const epochs = world.run.serverStore.loadBoot().epochs;
  assert.deepEqual(
    epochs.map((record) => [record.epoch, record.status, record.origin, record.cause]),
    [[BASELINE_EPOCH, "current", "issued", "first-start"]],
  );
});

test("the history check at 100 is the real chain's, as served and as every device holds it", () => {
  const world = baselineWorld();
  const baseline = world.baseline;
  assert.ok(baseline !== null);
  const recomputed = recomputedChecks(world);
  assert.equal(recomputed.get(BASELINE_HEAD), baseline.headCheck);
  const vault = world.run.serverStore.loadBoot().vaults[0];
  assert.equal(vault?.headCheck, baseline.headCheck);
  const page = world.run.serverStore.readPage({
    vault: "vault-1",
    after: toSeq(100n),
    memberOffset: null,
    pageSize: null,
  });
  assert.equal(page.head.check, baseline.headCheck);
  assert.equal(page.start.check, baseline.headCheck);
  const genesisPage = world.run.serverStore.readPage({
    vault: "vault-1",
    after: toSeq(0n),
    memberOffset: null,
    pageSize: null,
  });
  assert.equal(genesisPage.start.check, genesis("vault-1"));
});

test("Table R 4a: every epoch, lineage and position a device holds verifies for that device only", () => {
  const run = new ScriptedRun({ deferDeviceStart: true });
  const baseline = seedBaseline(run);
  const port = run.cryptoPort;
  for (const device of ["A", "B"]) {
    const other = device === "A" ? "B" : "A";
    const state = run.deviceDoubles(device).store.load();
    assert.ok(!("kind" in state), "the device store holds a snapshot");
    const sync = state.state;
    assert.equal(typeof sync.counter, "bigint");
    assert.ok(sync.epoch !== null && sync.lineage !== null && sync.cursor !== null);
    const to = { vault: "vault-1", device };
    const wrong = { vault: "vault-1", device: other };
    assert.equal(verifyEpoch(port, to, sync.epoch), true);
    assert.equal(verifyLineage(port, to, sync.lineage), true);
    assert.equal(sync.lineage.lineage, baseline.lineages.get(device));
    assert.equal(verifyPosition(port, to, sync.cursor), true);
    assert.equal(sync.cursor.seq, 100n);
    assert.equal(sync.cursor.check, baseline.headCheck);
    assert.equal(verifyEpoch(port, wrong, sync.epoch), false, "rule A2: bound to the device");
    assert.equal(verifyPosition(port, wrong, sync.cursor), false, "rule A2: bound to the device");
    assert.deepEqual(
      state.bindings.map((binding) => [binding.fileId, binding.base.revision, binding.appliedSeq]),
      [[BASELINE_FILE, BASELINE_REVISION, 100n]],
    );
  }
});

test("Table R 4a and 4b: A's next edit commits as R2 at 101, and B receives it", () => {
  const world = baselineWorld();
  world.deviceA.edit(BASELINE_PATH, C2);
  world.settle();
  world.expect.outcome("O1", "committed");
  world.expect.head().toBe(101n);
  world.expect.journal().toHaveLength(2);
  world.expect.serverFile(BASELINE_PATH).toHold(C2);
  world.expect.deviceFile("B", BASELINE_PATH).toHold(C2);
  world.expect.cursor("A").toBe(101n);
  world.expect.cursor("B").toBe(101n);
  world.expect.acknowledged("O1");

  const r2 = world.truth().server.revisions.find((revision) => revision.seq === 101n);
  assert.equal(r2?.file, BASELINE_FILE, "R2 is a revision of F1");
  assert.equal(r2?.ordinal, 2);
  assert.equal(r2?.contentHash, contentHash(C2));
  // The entry at 101 chains on from the seeded check at 100.
  const recomputed = recomputedChecks(world);
  assert.equal(recomputed.get(toSeq(101n)), world.run.serverStore.loadBoot().vaults[0]?.headCheck);
  const result = world.finish();
  assert.deepEqual(result.violations, []);
  assert.equal(result.status, "passed");
});

test("Table R 4a and 4b hold for B as well, after A's edit moved the head", () => {
  const world = baselineWorld();
  world.deviceA.edit(BASELINE_PATH, C2);
  world.settle();
  world.deviceB.edit(BASELINE_PATH, C3);
  world.settle();
  world.expect.outcome("O2", "committed");
  world.expect.head().toBe(102n);
  world.expect.deviceFile("A", BASELINE_PATH).toHold(C3);
  assert.deepEqual(world.finish().violations, []);
});

test("a new file created on A reaches B and the server", () => {
  const world = baselineWorld();
  const path = "notes/f.md";
  world.deviceA.create(path, "a new note");
  world.settle();
  world.expect.head().toBe(101n);
  world.expect.serverFile(path).toHold("a new note");
  world.expect.plainFile(path).toHold("a new note");
  world.expect.deviceFile("B", path).toHold("a new note");
  assert.deepEqual(world.finish().violations, []);
});

test("settling the bare baseline grows nothing and violates nothing", () => {
  const world = baselineWorld();
  const before = world.truth();
  world.settle();
  world.advance(600_000);
  world.settle();
  world.expect.head().toBe(100n);
  world.expect.journal().toHaveLength(1);
  assert.deepEqual(world.truth().server.revisions, before.server.revisions);
  assert.deepEqual(world.run.violations, []);
  const result = world.finish();
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.unfiredScript, []);
  assert.equal(result.status, "passed");
});

test("a baseline world replays exactly from its own schedule", () => {
  const world = baselineWorld(5);
  world.deviceA.edit(BASELINE_PATH, C2);
  world.settle();
  const schedule = world.run.schedule();
  assert.equal(schedule.deferDeviceStart, true);
  assert.ok(
    schedule.steps.some((step) => step.kind === "seed-server-commit"),
    "the seed is part of the schedule",
  );
  const replay = runScripted(schedule);
  const original = world.finish();
  assert.equal(replay.traceDigest, original.traceDigest);
  assert.equal(replay.finalStateDigest, original.finalStateDigest);
  assert.deepEqual(replay.violations, original.violations);
});

test("two baseline worlds with the same seed are identical", () => {
  const first = baselineWorld(9).finish();
  const second = baselineWorld(9).finish();
  assert.equal(first.traceDigest, second.traceDigest);
  assert.equal(first.finalStateDigest, second.finalStateDigest);
});

test("the baseline needs devices that have not started", () => {
  assert.throws(() => seedBaseline(new ScriptedRun()), /before the devices start/);
});

test("an empty world is still the default outside the scenario helper", () => {
  const world = new World();
  assert.equal(world.baseline, null);
  world.settle();
  world.expect.head().toBe(0n);
});
