import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Counter,
  type DeviceSyncState,
  type EpochId,
  type LineageId,
  lineageIdFromBytes,
  type Seq,
  sha256,
  toCounter,
  toSafeCount,
  toSeq,
  toServerTimeMs,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type { DeviceRecord } from "@obsidockd/server-core";
import {
  type Audience,
  genesis,
  genesisPosition,
  signEpoch,
  signLineage,
  signPosition,
} from "@obsidockd/server-core/journal";
import type { CrashContext, RandomCrashes } from "#src/driver.js";
import type { Odds } from "#src/faults/network-faults.js";
import { type FaultRegistration, FaultRegistry, type FaultSetup } from "#src/faults/registry.js";
import {
  NO_SERVER_STATE,
  type RestartSequenceSource,
  reachableLostSequences,
  rebuildJournalFault,
  restartGapCollideFault,
  restoreFaults,
  restoreOlderJournalFault,
  type ServerStateChange,
  type ServerStateFaultOptions,
  type ServerStateHooks,
  secretLossFault,
} from "#src/faults/restore-faults.js";
import { SERVER_NODE } from "#src/network.js";
import { RandomStreams } from "#src/rng.js";
import { SCRIPTED_EPOCH, SCRIPTED_VAULT, ScriptedRun } from "#src/run.js";
import { Trace } from "#src/trace.js";

const ALWAYS: Odds = { numerator: 1, denominator: 1 };
const NEVER: Odds = { numerator: 0, denominator: 1 };

/** A server state the test sets, recording every change a fault asks for. */
class FakeServer implements ServerStateHooks {
  heads: Seq[] = [];
  hold: string | null = null;
  rebuilding = false;
  readonly changes: ServerStateChange[] = [];
  readonly sequences: RestartSequenceSource[] = [];
  olderHeads(): readonly Seq[] {
    return this.heads;
  }
  syncHold(): string | null {
    return this.hold;
  }
  rebuildRunning(): boolean {
    return this.rebuilding;
  }
  whileDown(change: ServerStateChange): void {
    this.changes.push(change);
  }
  addRestartSequence(source: RestartSequenceSource): void {
    this.sequences.push(source);
  }
}

/** Installs one enabled restore fault over fake hooks. */
function installed(registration: FaultRegistration, seed = 7) {
  const streams = new RandomStreams(seed);
  const crashes: RandomCrashes[] = [];
  const server = new FakeServer();
  const trace = new Trace({ hash: sha256, capture: true });
  new FaultRegistry(streams, {
    registrations: [registration],
    enabled: [registration.id],
  }).install({
    network: {
      addRandomFaults: () => {
        throw new Error("restore faults must not touch the network");
      },
    },
    crashes: { addRandomCrashes: (source) => void crashes.push(source) },
    clock: {
      addSkew: () => {
        throw new Error("restore faults must not skew clocks");
      },
    },
    now: () => 0,
    record: (kind, fields) => void trace.record(0, kind, fields),
    server,
  });
  return { crashes, server, trace, stream: streams.stream(`fault:${registration.id}`) };
}

function boundary(node: string): CrashContext {
  return { node, phase: "input-received", kind: "request", subject: null };
}

const seq = (value: bigint): Seq => toSeq(value);

function only<T>(items: readonly T[]): T {
  assert.equal(items.length, 1);
  return items[0] as T;
}

test("FR-110 T182: restore-older-journal restores an older head of the current history, with or without evidence", () => {
  const fault = installed(
    restoreOlderJournalFault({ odds: ALWAYS, minDownMs: 5, maxDownMs: 9, outbound: "drop" }),
  );
  const source = only(fault.crashes);
  assert.equal(source.id, "restore-older-journal");
  fault.server.heads = [seq(1n), seq(2n), seq(3n)];
  assert.equal(source.decide(boundary("A"), 0), null);
  assert.equal(fault.stream.draws, 0, "a device boundary draws nothing");
  const evidence = new Set<boolean>();
  for (let i = 0; i < 40; i++) {
    const crash = source.decide(boundary(SERVER_NODE), 0);
    assert.ok(crash !== null);
    assert.ok(crash.downMs >= 5 && crash.downMs <= 9);
    assert.equal(crash.outbound, "drop");
  }
  assert.equal(fault.server.changes.length, 40);
  for (const change of fault.server.changes) {
    assert.equal(change.kind, "restore-older-journal");
    if (change.kind !== "restore-older-journal") continue;
    assert.ok(fault.server.heads.includes(change.toSeq));
    evidence.add(change.evidence);
  }
  assert.deepEqual([...evidence].sort(), [false, true], "both with and without evidence come up");
  // Chance, head, evidence and downtime: four draws for each restore.
  assert.equal(fault.stream.draws, 160);
  assert.equal(
    fault.trace.events.filter((event) => event.kind === "fault-restore-older-journal").length,
    40,
  );
});

test("FR-110 T182: restore-older-journal leaves the server up with no older head, or while a rebuild runs", () => {
  const fault = installed(restoreOlderJournalFault({ odds: ALWAYS }));
  const source = only(fault.crashes);
  assert.equal(source.decide(boundary(SERVER_NODE), 0), null);
  fault.server.heads = [seq(4n)];
  fault.server.rebuilding = true;
  assert.equal(source.decide(boundary(SERVER_NODE), 0), null);
  assert.deepEqual(fault.server.changes, []);
  assert.equal(fault.stream.draws, 2, "only the chance of acting is drawn");
});

test("FR-110 T182 FR-084: rebuild-journal begins with no hold, finishes while running, and never starts under another hold", () => {
  const fault = installed(rebuildJournalFault({ odds: ALWAYS, outbound: "deliver" }));
  const source = only(fault.crashes);
  assert.equal(source.decide(boundary("B"), 0), null);
  assert.ok(source.decide(boundary(SERVER_NODE), 0) !== null);
  fault.server.rebuilding = true;
  fault.server.hold = "rebuild-running";
  assert.ok(source.decide(boundary(SERVER_NODE), 0) !== null);
  fault.server.rebuilding = false;
  fault.server.hold = "restore-suspected";
  assert.equal(source.decide(boundary(SERVER_NODE), 0), null);
  assert.deepEqual(fault.server.changes, [
    { kind: "begin-rebuild-journal" },
    { kind: "finish-rebuild-journal" },
  ]);
  // Chance and downtime for each change, and the chance alone under another hold.
  assert.equal(fault.stream.draws, 5);
});

test("FR-110 T182 FR-010: secret-loss loses the secret while the server is down", () => {
  const fault = installed(secretLossFault({ odds: ALWAYS, minDownMs: 3, maxDownMs: 3 }));
  const source = only(fault.crashes);
  const crash = source.decide(boundary(SERVER_NODE), 0);
  assert.ok(crash !== null);
  assert.equal(crash.downMs, 3);
  assert.ok(crash.outbound === "drop" || crash.outbound === "deliver");
  assert.deepEqual(fault.server.changes, [{ kind: "secret-loss" }]);
});

test("FR-110 T182: a restore fault that never acts draws exactly once per server boundary", () => {
  for (const registration of [
    restoreOlderJournalFault({ odds: NEVER }),
    rebuildJournalFault({ odds: NEVER }),
    secretLossFault({ odds: NEVER }),
  ]) {
    const fault = installed(registration);
    fault.server.heads = [seq(1n)];
    const source = only(fault.crashes);
    for (const node of [SERVER_NODE, "A", SERVER_NODE, "B", SERVER_NODE]) {
      assert.equal(source.decide(boundary(node), 0), null);
    }
    assert.equal(fault.stream.draws, 3, registration.id);
    assert.deepEqual(fault.server.changes, []);
  }
});

test("FR-110 T182 SP-304: restart-gap-collide picks a lost sequence at each restore, and draws nothing with none", () => {
  const fault = installed(restartGapCollideFault());
  assert.deepEqual(fault.crashes, [], "it adds no crashes of its own");
  const source = only(fault.server.sequences);
  assert.equal(source.id, "restart-gap-collide");
  assert.equal(source.choose([]), null);
  assert.equal(fault.stream.draws, 0);
  const lost = [seq(5n), seq(6n), seq(7n)];
  const chosen = new Set<Seq>();
  for (let i = 0; i < 30; i++) {
    const picked = source.choose(lost);
    assert.ok(picked !== null && lost.includes(picked));
    chosen.add(picked);
  }
  assert.equal(chosen.size, 3);
  assert.equal(fault.stream.draws, 30);
});

test("FR-110 T182: only lost sequences one largest restart gap past the restored head can collide", () => {
  const gap = 1n << 33n;
  assert.deepEqual(
    reachableLostSequences(
      [seq(9n), seq(4n), seq(3n), seq(4n), seq(4n + gap), seq(5n + gap)],
      seq(3n),
    ),
    [seq(4n), seq(9n), seq(4n + gap)],
  );
});

test("FR-110 T182: the restore faults refuse odds, downtimes and outbound fates that make no sense, and register in order", () => {
  const bad: readonly ServerStateFaultOptions[] = [
    { odds: { numerator: 2, denominator: 1 } },
    { odds: { numerator: 0, denominator: 0 } },
    { minDownMs: 0 },
    { minDownMs: 10, maxDownMs: 5 },
    { maxDownMs: 1.5 },
    { outbound: "sometimes" as never },
  ];
  for (const options of bad) {
    assert.throws(() => restoreOlderJournalFault(options), RangeError);
    assert.throws(() => rebuildJournalFault(options), RangeError);
    assert.throws(() => secretLossFault(options), RangeError);
  }
  assert.throws(
    () => restoreOlderJournalFault({ evidenceOdds: { numerator: 3, denominator: 2 } }),
    RangeError,
  );
  assert.deepEqual(
    restoreFaults().map((registration) => registration.id),
    ["restore-older-journal", "rebuild-journal", "secret-loss", "restart-gap-collide"],
  );
  assert.throws(() => NO_SERVER_STATE.olderHeads(), /no server state/);
});

/** A registration that only hands the test the `server` hook the run installs. */
function probe() {
  let hooks: ServerStateHooks | null = null;
  const registration: FaultRegistration = {
    id: "server-state-probe",
    install: ({ server }) => {
      hooks = server;
    },
  };
  return {
    registration,
    get hooks(): ServerStateHooks {
      assert.ok(hooks !== null);
      return hooks;
    },
  };
}

const COUNTER: Counter = toCounter(1n);

/**
 * The real cores over an empty vault: the server serves vault V at `check(0)` under E1, and each
 * device is paired and synced at sequence 0, so the first save commits at sequence 1.
 */
function emptyVault(faults: FaultSetup, seed = 1): ScriptedRun {
  const devices = ["A", "B"];
  const run = new ScriptedRun({
    seed,
    devices,
    deferDeviceStart: true,
    captureTrace: true,
    faults,
    // The probe changes the server's state outside the schedule, which a twin cannot repeat.
    twin: false,
  });
  const vault = SCRIPTED_VAULT;
  const epoch: EpochId = SCRIPTED_EPOCH;
  const head0 = toSeq(0n);
  run.apply({ kind: "settle" });
  run.seedServerCommit({
    vault,
    expect: { head: head0, files: [] },
    vaultUpdate: {
      nextSeq: toSeq(1n),
      head: head0,
      headCheck: genesis(vault),
      entryCount: toSafeCount(0),
    },
    position: genesisPosition(vault),
    epochs: [
      {
        epoch,
        status: "current",
        origin: "issued",
        cause: "first-start",
        createdAt: toServerTimeMs(0),
      },
    ],
  });
  devices.forEach((device, index) => {
    const lineage: LineageId = lineageIdFromBytes(new Uint8Array(16).fill(0x10 + index));
    const record: DeviceRecord = {
      deviceId: device,
      vaultId: vault,
      currentLineage: lineage,
      lastCounter: COUNTER,
      lastRequestDigest: null,
      lastDeclaredCursor: head0,
      reconcileOpen: false,
      cursorAdvancedAt: null,
      lastAckAt: null,
      report: null,
      lastContactAt: null,
      lastRejection: null,
      flags: [],
    };
    run.seedServerCommit({
      vault,
      expect: { head: head0, files: [] },
      device: record,
      lineages: [{ lineage, deviceId: device, epoch, status: "current" }],
    });
    run.auth.bindLineage(device, lineage);
    const to: Audience = { vault, device };
    const at0 = signPosition(run.cryptoPort, to, epoch, head0, genesis(vault));
    const state: DeviceSyncState = {
      storeStamp: new Uint8Array(16).fill(0x50 + index),
      epoch: signEpoch(run.cryptoPort, to, epoch),
      lineage: signLineage(run.cryptoPort, to, lineage, epoch),
      counter: COUNTER,
      cursor: at0,
      seen: at0,
      outstanding: null,
      lastPull: { atHead: true, epoch },
      firstPullPending: false,
      coldStart: null,
    };
    run.seedDeviceCommit(device, { state, putBindings: [] });
  });
  for (const device of devices) run.apply({ kind: "start-device", device });
  run.apply({ kind: "settle" });
  return run;
}

function save(run: ScriptedRun, device: string, path: string, text: string): void {
  run.apply({
    kind: "save",
    device,
    path: path as VaultPath,
    content: utf8Encode(text),
    derived: "local",
  });
  run.apply({ kind: "settle" });
}

/**
 * Three files committed, by A and then B, at sequences 1 to 3, with both devices caught up. Returns
 * the history check the server held at each head.
 */
function synced(faults: FaultSetup, seed = 1) {
  const run = emptyVault(faults, seed);
  const checks = new Map<Seq, string>();
  for (const [device, path, text] of [
    ["A", "notes/a.md", "one"],
    ["A", "notes/b.md", "two"],
    ["B", "notes/c.md", "three"],
  ] as const) {
    save(run, device, path, text);
    const vault = vaultOf(run);
    checks.set(vault.head, vault.headCheck);
  }
  run.apply({ kind: "advance", ms: 600_000 });
  run.apply({ kind: "settle" });
  return { run, checks };
}

/** A synced run with the probe, and any other restore faults, enabled. */
function probed(extra: readonly FaultRegistration[] = []) {
  const p = probe();
  const registrations = [p.registration, ...extra];
  const { run, checks } = synced({
    registrations,
    enabled: registrations.map((registration) => registration.id),
  });
  assert.equal(run.head(), 3n);
  return { run, checks, hooks: p.hooks };
}

function vaultOf(run: ScriptedRun) {
  const vault = run.serverStore.loadBoot().vaults[0];
  assert.ok(vault !== undefined);
  return vault;
}

/** The server goes down, the change is made while it is down, and it starts again. */
function whileDown(run: ScriptedRun, hooks: ServerStateHooks, change: ServerStateChange): void {
  hooks.whileDown(change);
  run.apply({ kind: "crash", node: SERVER_NODE });
  run.apply({ kind: "restart", node: SERVER_NODE });
}

/** Each device returns to the app, which starts a check at once (SP-327). */
function checkNow(run: ScriptedRun): void {
  for (const device of ["A", "B"])
    run.apply({ kind: "app-state", device, state: "returned-to-app" });
  run.apply({ kind: "advance", ms: 10_000 });
}

/** How many rejections with this code the server sent. */
function rejected(run: ScriptedRun, code: string): number {
  return run.wire.filter(
    (record) =>
      record.event === "response-sent" &&
      record.response.kind === "rejection" &&
      record.response.code === code,
  ).length;
}

/** The server's plain files, as text by path. */
function plainFiles(run: ScriptedRun): Record<string, string> {
  const store = run.serverStore;
  return Object.fromEntries(
    store.plainPaths(SCRIPTED_VAULT).map((path) => {
      const bytes = store.userRead(SCRIPTED_VAULT, path);
      return [path, bytes === null ? "" : new TextDecoder().decode(bytes)];
    }),
  );
}

function causeOfCurrentEpoch(run: ScriptedRun): string {
  const { meta, epochs } = run.serverStore.loadBoot();
  const current = epochs.find((record) => record.epoch === meta.currentEpoch);
  assert.ok(current !== undefined);
  return current.cause;
}

const ALL_FILES = { "notes/a.md": "one", "notes/b.md": "two", "notes/c.md": "three" };

test("FR-110 T182 SP-221 FR-114: registered but disabled restore faults change nothing about a run", () => {
  const baseline = synced({ registrations: [] }).run.finish();
  const { run } = synced({ registrations: restoreFaults() });
  const registered = run.finish();
  assert.equal(baseline.status, "passed");
  assert.equal(registered.status, "passed");
  assert.equal(registered.traceDigest, baseline.traceDigest);
  assert.equal(registered.finalStateDigest, baseline.finalStateDigest);
  assert.equal(registered.steps, baseline.steps);
  for (const registration of restoreFaults()) {
    assert.equal(run.driver.streams.stream(`fault:${registration.id}`).draws, 0);
  }
});

test("FR-110 T182 SP-161: a restore without evidence goes unnoticed at startup, and a device's history check catches it", () => {
  const { run, hooks } = probed();
  assert.deepEqual(hooks.olderHeads(), [seq(1n), seq(2n)]);
  whileDown(run, hooks, { kind: "restore-older-journal", toSeq: seq(1n), evidence: false });
  // The whole state at head 1 is back: journal, plain files and the secret's generation.
  assert.equal(run.head(), 1n);
  assert.deepEqual(plainFiles(run), { "notes/a.md": "one" });
  assert.equal(run.ledger.log.rollbacks.length, 1);
  assert.deepEqual(hooks.olderHeads(), []);
  checkNow(run);
  assert.equal(run.serverStore.loadBoot().meta.currentEpoch, SCRIPTED_EPOCH, "no new epoch");
  assert.ok(rejected(run, "cursor-outside-history") > 0);
  assert.equal(hooks.syncHold(), "restore-suspected");
  assert.deepEqual(run.violations, []);
  // The owner's decision ends the hold in the heal phase, and the devices recover.
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  assert.equal(result.status, "passed");
  assert.equal(hooks.syncHold(), null);
});

test("FR-110 T182 SP-157: a restore with its evidence in place is noticed at startup, with a new epoch and suspended devices", () => {
  const { run, hooks } = probed();
  whileDown(run, hooks, { kind: "restore-older-journal", toSeq: seq(2n), evidence: true });
  assert.equal(run.head(), 2n);
  assert.deepEqual(plainFiles(run), { "notes/a.md": "one", "notes/b.md": "two" });
  checkNow(run);
  const { meta } = run.serverStore.loadBoot();
  assert.notEqual(meta.currentEpoch, SCRIPTED_EPOCH);
  assert.equal(causeOfCurrentEpoch(run), "restore-detected");
  assert.equal(meta.devicesSuspendedSince, meta.currentEpoch);
  assert.ok(rejected(run, "device-suspended") > 0);
  assert.deepEqual(run.violations, []);
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  assert.equal(result.status, "passed");
});

test("INV-8: a restore made at the crash that ends a rejected job is not that job's change (seed 1237)", () => {
  const { run, hooks } = probed();
  whileDown(run, hooks, { kind: "restore-older-journal", toSeq: seq(2n), evidence: true });
  run.apply({ kind: "app-state", device: "A", state: "returned-to-app" });
  // The server has sent the rejection and its send has not completed, so the job has not ended.
  for (let ms = 0; rejected(run, "device-suspended") === 0; ms++) {
    assert.ok(ms < 60_000, "the server rejects the suspended device");
    run.apply({ kind: "advance", ms: 1 });
  }
  assert.equal(run.ledger.log.rejections.length, 0, "the rejected job is still open");
  hooks.whileDown({ kind: "restore-older-journal", toSeq: seq(1n), evidence: true });
  run.apply({ kind: "crash", node: SERVER_NODE });
  const [judged] = run.ledger.log.rejections;
  assert.equal(judged?.code, "device-suspended");
  assert.deepEqual(judged?.before.journal, judged?.after.journal);
  run.apply({ kind: "restart", node: SERVER_NODE });
  assert.deepEqual(run.violations, []);
});

test("FR-110 T182 SP-304: restart-gap-collide makes the restored server issue a lost sequence again, with a different history check", () => {
  const { run, hooks, checks } = probed([restartGapCollideFault()]);
  run.apply({ kind: "crash", node: "A" });
  run.apply({ kind: "crash", node: "B" });
  whileDown(run, hooks, { kind: "restore-older-journal", toSeq: seq(1n), evidence: false });
  const drawn = run.driver.trace.events.find((event) => event.kind === "fault-restart-gap-collide");
  const chosen = toSeq(BigInt(String(drawn?.fields[0]?.[1])));
  assert.ok(chosen === 2n || chosen === 3n, "a sequence the lost history issued");
  run.apply({ kind: "settle" });
  // The gap commit took the chosen sequence in place of a drawn restart gap.
  assert.equal(vaultOf(run).nextSeq, chosen);
  run.apply({
    kind: "server-origin-change",
    change: {
      origin: "web",
      action: "create",
      vault: SCRIPTED_VAULT,
      path: "notes/e.md" as VaultPath,
      base: null,
    },
    content: utf8Encode("five"),
  });
  run.apply({ kind: "settle" });
  const reissued = vaultOf(run);
  assert.equal(reissued.head, chosen);
  assert.notEqual(reissued.headCheck, checks.get(chosen), "same sequence, different history");
  // The devices come back holding positions from the lost history, which check 4b rejects.
  run.apply({ kind: "restart", node: "A" });
  run.apply({ kind: "restart", node: "B" });
  run.apply({ kind: "advance", ms: 60_000 });
  assert.ok(rejected(run, "cursor-outside-history") > 0);
  assert.deepEqual(run.violations, [], "INV-6 holds: the position carries a different check");
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  assert.equal(result.status, "passed");
});

test("FR-110 T182 FR-084 SP-167: rebuild-journal holds sync while it runs, survives a restart, and ends with a new epoch and no file lost", () => {
  const { run, hooks } = probed();
  whileDown(run, hooks, { kind: "begin-rebuild-journal" });
  checkNow(run);
  assert.equal(hooks.syncHold(), "rebuild-running");
  assert.equal(hooks.rebuildRunning(), true);
  assert.ok(rejected(run, "sync-unavailable") > 0);
  // A restart in the middle of the rebuild keeps the hold.
  run.apply({ kind: "crash", node: SERVER_NODE });
  run.apply({ kind: "restart", node: SERVER_NODE });
  run.apply({ kind: "advance", ms: 60_000 });
  assert.equal(hooks.syncHold(), "rebuild-running");
  whileDown(run, hooks, { kind: "finish-rebuild-journal" });
  assert.equal(hooks.rebuildRunning(), false);
  assert.equal(causeOfCurrentEpoch(run), "rebuild-journal");
  const { meta } = run.serverStore.loadBoot();
  assert.equal(meta.devicesSuspendedSince, meta.currentEpoch);
  assert.equal(run.head(), 3n, "the rebuilt journal keeps every entry");
  assert.deepEqual(plainFiles(run), ALL_FILES);
  assert.deepEqual(run.violations, []);
  // The devices recover: the run settles with every invariant held at quiescence.
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  assert.equal(result.status, "passed");
  assert.deepEqual(plainFiles(run), ALL_FILES);
});

test("FR-110 T182 FR-084: the heal phase finishes a rebuild-journal still running", () => {
  const { run, hooks } = probed();
  whileDown(run, hooks, { kind: "begin-rebuild-journal" });
  run.apply({ kind: "advance", ms: 60_000 });
  assert.equal(hooks.syncHold(), "rebuild-running");
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  assert.equal(result.status, "passed");
  assert.equal(hooks.rebuildRunning(), false);
  assert.equal(causeOfCurrentEpoch(run), "rebuild-journal");
  assert.deepEqual(plainFiles(run), ALL_FILES);
});

test("FR-110 T182 FR-010: after secret-loss the server starts with a new secret and a new epoch, and the devices recover", () => {
  const { run, hooks } = probed();
  whileDown(run, hooks, { kind: "secret-loss" });
  run.apply({ kind: "settle" });
  const { meta } = run.serverStore.loadBoot();
  assert.equal(meta.secretGeneration, 2);
  assert.equal(meta.secretReplaced, true);
  assert.equal(causeOfCurrentEpoch(run), "secret-lost");
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  assert.equal(result.status, "passed");
  assert.deepEqual(plainFiles(run), ALL_FILES);
});

test("FR-110 T182 FR-010: a restore brings back the secret of the restored state's generation", () => {
  const { run, hooks } = probed();
  whileDown(run, hooks, { kind: "secret-loss" });
  run.apply({ kind: "advance", ms: 1_000 });
  assert.equal(run.serverStore.loadBoot().meta.secretGeneration, 2);
  whileDown(run, hooks, { kind: "restore-older-journal", toSeq: seq(2n), evidence: false });
  const boot = run.serverStore.loadBoot();
  assert.equal(boot.meta.secretGeneration, 1);
  assert.equal(boot.secretStatus, "current", "no replacement is pending in the restored state");
  assert.deepEqual(run.violations, []);
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  assert.equal(result.status, "passed");
});

test("FR-110 T182 K1: a random secret-loss acts through its own stream, every invariant judged during the run holds, and the run replays from its seed", () => {
  const faults = (): FaultSetup => ({
    registrations: [secretLossFault({ odds: { numerator: 1, denominator: 40 }, maxDownMs: 2_000 })],
    enabled: ["secret-loss"],
  });
  const acted = (run: ScriptedRun): boolean =>
    run.driver.trace.events.some((event) => event.kind === "fault-secret-loss");
  let seed = 1;
  let first = synced(faults(), seed).run;
  while (!acted(first)) {
    seed += 1;
    assert.ok(seed <= 50, "no seed lost the secret");
    first = synced(faults(), seed).run;
  }
  assert.ok(first.serverStore.loadBoot().meta.secretGeneration >= 2);
  assert.deepEqual(first.violations, []);
  const again = synced(faults(), seed).run;
  assert.equal(again.driver.trace.digest, first.driver.trace.digest);
  // With the faults off, the devices recover from every lost secret.
  const result = first.finish();
  assert.deepEqual(result.violations, []);
  assert.equal(result.status, "passed");
  assert.deepEqual(plainFiles(first), ALL_FILES);
});

// Scripted server-state changes (T175): the same changes, made by a scenario step.

test("T175: a scripted server-state change is refused while the server is up", () => {
  const { run } = synced({ registrations: [] });
  assert.throws(
    () =>
      run.apply({
        kind: "server-state",
        change: { kind: "restore-older-journal", toSeq: seq(1n), evidence: false },
      }),
    /must be down/,
  );
  assert.equal(run.head(), 3n);
});

test("T175 SP-161: a scripted restore without evidence puts back the whole state, and a history check catches it", () => {
  const { run } = synced({ registrations: [] });
  run.apply({ kind: "crash", node: SERVER_NODE });
  run.apply({
    kind: "server-state",
    change: { kind: "restore-older-journal", toSeq: seq(1n), evidence: false },
  });
  run.apply({ kind: "restart", node: SERVER_NODE });
  assert.equal(run.head(), 1n);
  assert.deepEqual(plainFiles(run), { "notes/a.md": "one" });
  assert.equal(run.ledger.log.rollbacks.length, 1);
  checkNow(run);
  assert.ok(rejected(run, "cursor-outside-history") > 0);
  assert.equal(run.serverStore.loadBoot().meta.syncHold?.reason, "restore-suspected");
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  assert.equal(result.status, "passed");
});

test("T175 FR-084: scripted rebuild-journal steps hold sync while it runs and end with a new epoch", () => {
  const { run } = synced({ registrations: [] });
  run.apply({ kind: "crash", node: SERVER_NODE });
  run.apply({ kind: "server-state", change: { kind: "begin-rebuild-journal" } });
  run.apply({ kind: "restart", node: SERVER_NODE });
  run.apply({ kind: "settle" });
  assert.equal(run.serverStore.loadBoot().meta.syncHold?.reason, "rebuild-running");
  run.apply({ kind: "crash", node: SERVER_NODE });
  run.apply({ kind: "server-state", change: { kind: "finish-rebuild-journal" } });
  run.apply({ kind: "restart", node: SERVER_NODE });
  run.apply({ kind: "settle" });
  assert.equal(causeOfCurrentEpoch(run), "rebuild-journal");
  assert.equal(run.serverStore.loadBoot().meta.syncHold, null);
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  assert.equal(result.status, "passed");
});

test("T175 FR-080: the restore evidence can be scripted to report a wrong volume at the next start", () => {
  const { run } = synced({ registrations: [] });
  run.apply({ kind: "crash", node: SERVER_NODE });
  run.apply({
    kind: "seed",
    target: { double: "restore-evidence" },
    method: "reportProblem",
    args: ["wrong-volume"],
  });
  run.apply({ kind: "restart", node: SERVER_NODE });
  run.apply({ kind: "settle" });
  checkNow(run);
  assert.ok(rejected(run, "sync-unavailable") > 0);
  assert.ok(
    run.wire.every(
      (record) =>
        record.event !== "response-sent" ||
        record.response.kind !== "rejection" ||
        record.response.code !== "sync-unavailable" ||
        record.response.reason === "wrong-volume",
    ),
  );
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  assert.equal(result.status, "passed");
});

// A restored older store and the retention floor (FR-010; seed 477 at 230 actions, no-quiescence).
// The floor comes from the retention interface, outside the store's tables. Before the fix a restore
// left the floor above the restored head, so every pull and every cold-start snapshot was
// `cursor-expired`, and the devices began reconciles for ever.

function syncedWithFloors(floors: readonly bigint[]): ScriptedRun {
  const { run } = synced({ registrations: [] });
  for (const floor of floors) {
    run.retention.proposeFloor(SCRIPTED_VAULT, seq(floor));
    run.retention.runMaintenance(SCRIPTED_VAULT);
  }
  assert.equal(run.retention.floor(SCRIPTED_VAULT), seq(floors.at(-1) ?? 0n));
  return run;
}

function restoreTo(run: ScriptedRun, to: bigint, evidence: boolean): void {
  run.apply({ kind: "crash", node: SERVER_NODE });
  run.apply({
    kind: "server-state",
    change: { kind: "restore-older-journal", toSeq: seq(to), evidence },
  });
  run.apply({ kind: "restart", node: SERVER_NODE });
}

test("FR-010 FR-110: a restored store's floor goes back to the highest floor the restored head reaches, and the devices settle", () => {
  const run = syncedWithFloors([2n, 3n]);
  restoreTo(run, 2n, true);
  assert.equal(run.retention.floor(SCRIPTED_VAULT), 2n);
  assert.deepEqual(run.finish().violations, []);
});

test("FR-010 FR-110: with no floor at or below the restored head, a restored store's floor goes back to 0", () => {
  const run = syncedWithFloors([3n]);
  restoreTo(run, 1n, true);
  assert.equal(run.retention.floor(SCRIPTED_VAULT), 0n);
  assert.deepEqual(run.finish().violations, []);
});

test("FR-010 FR-110 near miss: a floor at or below the restored head stays where it is", () => {
  const run = syncedWithFloors([1n]);
  restoreTo(run, 2n, false);
  assert.equal(run.retention.floor(SCRIPTED_VAULT), 1n);
});
