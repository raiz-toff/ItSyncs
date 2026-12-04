import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@obsidockd/protocol";
import type { CrashContext, RandomCrashes } from "#src/driver.js";
import {
  type CrashFaultOptions,
  crashFaults,
  deviceCrashFault,
  serverCrashFault,
} from "#src/faults/crash-faults.js";
import type { Odds } from "#src/faults/network-faults.js";
import { type FaultRegistration, FaultRegistry, type FaultSetup } from "#src/faults/registry.js";
import { NO_SERVER_STATE } from "#src/faults/restore-faults.js";
import { SERVER_NODE } from "#src/network.js";
import { CORE_STREAM_LABELS, RandomStreams } from "#src/rng.js";
import { ScriptedRun } from "#src/run.js";
import { Trace } from "#src/trace.js";

const ALWAYS: Odds = { numerator: 1, denominator: 1 };
const NEVER: Odds = { numerator: 0, denominator: 1 };

/** Installs one enabled crash fault over fake hooks, and hands back the source it added. */
function installed(registration: FaultRegistration, seed = 5) {
  const streams = new RandomStreams(seed);
  const sources: RandomCrashes[] = [];
  const registry = new FaultRegistry(streams, {
    registrations: [registration],
    enabled: [registration.id],
  });
  const trace = new Trace({ hash: sha256, capture: true });
  registry.install({
    network: { addRandomFaults: () => undefined },
    crashes: { addRandomCrashes: (source) => void sources.push(source) },
    clock: {
      addSkew: () => {
        throw new Error("crash faults must not skew clocks");
      },
    },
    now: () => 0,
    record: (kind, fields) => void trace.record(0, kind, fields),
    server: NO_SERVER_STATE,
  });
  assert.equal(sources.length, 1);
  const source = sources[0] as RandomCrashes;
  return { source, stream: streams.stream(`fault:${registration.id}`) };
}

function boundary(node: string, kind = "request"): CrashContext {
  return { node, phase: "input-received", kind, subject: null };
}

/**
 * The real cores start, settle and let a minute pass. Devices with no stored state start the
 * cold-start reconcile, so the run crosses startup, request and timer boundaries on every node.
 */
function scripted(faults?: FaultSetup, seed = 1) {
  const run = new ScriptedRun({
    seed,
    captureTrace: true,
    ...(faults === undefined ? {} : { faults }),
  });
  run.apply({ kind: "settle" });
  run.apply({ kind: "advance", ms: 60_000 });
  run.apply({ kind: "settle" });
  const result = run.finish();
  const draws = Object.fromEntries(
    CORE_STREAM_LABELS.map((label) => [label, run.driver.streams.stream(label).draws]),
  );
  return { run, result, draws };
}

function crashesIn(run: ScriptedRun, fault: string): readonly string[] {
  return run.driver.trace.events
    .filter((event) => event.kind === "fault-crash")
    .filter((event) => event.fields.some(([key, value]) => key === "fault" && value === fault))
    .map((event) => String(event.fields.find(([key]) => key === "node")?.[1]));
}

test("FR-110 T180: server-crash crashes only the server, drawing the decision, downtime and outbound fate", () => {
  const { source, stream } = installed(
    serverCrashFault({ odds: ALWAYS, minDownMs: 10, maxDownMs: 20 }),
  );
  assert.equal(source.id, "server-crash");
  assert.equal(source.decide(boundary("A"), 0), null);
  assert.equal(source.decide(boundary("B"), 0), null);
  assert.equal(stream.draws, 0, "a device boundary draws nothing from server-crash");
  const crash = source.decide(boundary(SERVER_NODE), 0);
  assert.ok(crash !== null);
  assert.ok(crash.downMs >= 10 && crash.downMs <= 20);
  assert.ok(crash.outbound === "drop" || crash.outbound === "deliver");
  assert.equal(stream.draws, 3);
});

test("FR-110 T180: device-crash crashes only devices, and a fixed outbound fate draws nothing for it", () => {
  const { source, stream } = installed(
    deviceCrashFault({ odds: ALWAYS, minDownMs: 7, maxDownMs: 7, outbound: "deliver" }),
  );
  assert.equal(source.id, "device-crash");
  assert.equal(source.decide(boundary(SERVER_NODE), 0), null);
  assert.equal(stream.draws, 0, "a server boundary draws nothing from device-crash");
  assert.deepEqual(source.decide(boundary("A", "start"), 0), { downMs: 7, outbound: "deliver" });
  assert.equal(stream.draws, 2);
});

test("FR-110 T180: a crash fault that never fires still draws exactly once per boundary of its kind", () => {
  const server = installed(serverCrashFault({ odds: NEVER }));
  const device = installed(deviceCrashFault({ odds: NEVER }));
  for (const node of [SERVER_NODE, "A", "B", SERVER_NODE]) {
    assert.equal(server.source.decide(boundary(node), 0), null);
    assert.equal(device.source.decide(boundary(node), 0), null);
  }
  assert.equal(server.stream.draws, 2);
  assert.equal(device.stream.draws, 2);
});

test("FR-110 T180: the crash faults refuse odds, downtimes and outbound fates that make no sense", () => {
  const bad: readonly CrashFaultOptions[] = [
    { odds: { numerator: 2, denominator: 1 } },
    { odds: { numerator: 0, denominator: 0 } },
    { minDownMs: 0 },
    { minDownMs: 10, maxDownMs: 5 },
    { maxDownMs: 1.5 },
    { outbound: "sometimes" as never },
  ];
  for (const options of bad) {
    assert.throws(() => serverCrashFault(options), RangeError);
    assert.throws(() => deviceCrashFault(options), RangeError);
  }
  assert.deepEqual(
    crashFaults().map((registration) => registration.id),
    ["server-crash", "device-crash"],
  );
});

test("FR-110 T180 SP-221: registered but disabled crash faults change nothing about a run", () => {
  const baseline = scripted();
  const registered = scripted({ registrations: crashFaults() });
  assert.equal(baseline.result.status, "passed");
  assert.equal(registered.result.status, "passed");
  assert.equal(registered.result.traceDigest, baseline.result.traceDigest);
  assert.equal(registered.result.finalStateDigest, baseline.result.finalStateDigest);
  assert.equal(registered.result.steps, baseline.result.steps);
  assert.deepEqual(registered.draws, baseline.draws);
  for (const id of ["server-crash", "device-crash"]) {
    assert.equal(registered.run.driver.streams.stream(`fault:${id}`).draws, 0);
  }
});

test("FR-110 T180: enabled crash faults that never fire leave the run's state and other streams unchanged", () => {
  const baseline = scripted();
  const quiet = scripted({
    registrations: [serverCrashFault({ odds: NEVER }), deviceCrashFault({ odds: NEVER })],
    enabled: ["server-crash", "device-crash"],
  });
  assert.equal(quiet.result.status, "passed");
  assert.equal(quiet.result.finalStateDigest, baseline.result.finalStateDigest);
  assert.equal(quiet.result.steps, baseline.result.steps);
  assert.deepEqual(quiet.draws, baseline.draws);
  assert.ok(quiet.run.driver.streams.stream("fault:server-crash").draws > 0);
  assert.ok(quiet.run.driver.streams.stream("fault:device-crash").draws > 0);
});

test("FR-110 T180: a device crashed by device-crash comes back after its drawn downtime", () => {
  const run = new ScriptedRun({
    captureTrace: true,
    faults: {
      registrations: [deviceCrashFault({ odds: ALWAYS, minDownMs: 500, maxDownMs: 500 })],
      enabled: ["device-crash"],
    },
    // The test drives the driver and ends the fault outside the schedule, which a twin cannot repeat.
    twin: false,
  });
  // Every device crashes as its start input arrives, before its machine sees it.
  assert.equal(run.driver.isUp("A"), true);
  run.driver.run({ maxSteps: 50 });
  assert.equal(run.driver.isUp(SERVER_NODE), true, "device-crash never touches the server");
  const firstCrashes = crashesIn(run, "device-crash");
  assert.deepEqual(firstCrashes.slice(0, 2), ["A", "B"]);
  const crash = run.driver.trace.events.find((event) => event.kind === "fault-crash");
  assert.ok(crash !== undefined);
  assert.deepEqual(
    crash.fields.filter(([key]) => key === "phase" || key === "kind" || key === "restart-at"),
    [
      ["phase", "input-received"],
      ["kind", "start"],
      ["restart-at", crash.time + 500],
    ],
  );
  // The heal phase ends the fault: the next restart brings each device up for good.
  run.driver.endRandomCrashes();
  const drawsAtHeal = run.driver.streams.stream("fault:device-crash").draws;
  run.apply({ kind: "settle" });
  assert.equal(run.driver.isUp("A"), true);
  assert.equal(run.driver.isUp("B"), true);
  assert.ok(run.driver.incarnationOf("A") >= 2);
  assert.equal(run.driver.streams.stream("fault:device-crash").draws, drawsAtHeal);
  assert.equal(run.finish().status, "passed");
});

/** The first seed in 1 to 200 whose run with this fault crashes `node` at least once. */
function firstCrashingRun(registration: FaultRegistration, node: (id: string) => boolean) {
  for (let seed = 1; seed <= 200; seed++) {
    const attempt = scripted({ registrations: [registration], enabled: [registration.id] }, seed);
    if (crashesIn(attempt.run, registration.id).some(node)) return { seed, ...attempt };
  }
  throw new Error(`no seed made ${registration.id} fire`);
}

test("FR-110 T180: random server crashes are survived, every invariant holds, and the run replays from its seed", () => {
  const fault = () =>
    serverCrashFault({ odds: { numerator: 1, denominator: 15 }, maxDownMs: 2_000 });
  const crashed = firstCrashingRun(fault(), (node) => node === SERVER_NODE);
  assert.deepEqual(crashed.result.violations, []);
  assert.equal(crashed.result.status, "passed");
  assert.ok(crashed.run.driver.incarnationOf(SERVER_NODE) >= 2);
  const again = scripted({ registrations: [fault()], enabled: ["server-crash"] }, crashed.seed);
  assert.equal(again.result.traceDigest, crashed.result.traceDigest);
  assert.equal(again.result.finalStateDigest, crashed.result.finalStateDigest);
});

test("FR-110 T180: random device crashes are survived, every invariant holds, and the run replays from its seed", () => {
  const fault = () =>
    deviceCrashFault({ odds: { numerator: 1, denominator: 15 }, maxDownMs: 2_000 });
  const crashed = firstCrashingRun(fault(), (node) => node !== SERVER_NODE);
  assert.deepEqual(crashed.result.violations, []);
  assert.equal(crashed.result.status, "passed");
  assert.equal(crashed.run.driver.incarnationOf(SERVER_NODE), 1);
  const again = scripted({ registrations: [fault()], enabled: ["device-crash"] }, crashed.seed);
  assert.equal(again.result.traceDigest, crashed.result.traceDigest);
  assert.equal(again.result.finalStateDigest, crashed.result.finalStateDigest);
});
