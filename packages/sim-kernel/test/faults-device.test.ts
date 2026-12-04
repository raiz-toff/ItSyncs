import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceInput } from "@obsidockd/device-core";
import { InMemoryDeviceStore } from "@obsidockd/device-core/testing";
import { sha256, sha256ContentHash, utf8Encode, type VaultPath } from "@obsidockd/protocol";
import type { ServerInput } from "@obsidockd/server-core";
import {
  type CrashContext,
  EffectDriver,
  type FlushContext,
  type FlushDelays,
  type RandomDeviceFaults,
} from "#src/driver.js";
import {
  type DeviceStateLossOptions,
  deviceCloneFault,
  deviceFaults,
  deviceStateLossFault,
  type FlushDelayOptions,
  flushDelayFault,
  type LiveConnectionDownOptions,
  liveConnectionDownFault,
} from "#src/faults/device-faults.js";
import type { Odds } from "#src/faults/network-faults.js";
import {
  type FaultHooks,
  type FaultRegistration,
  FaultRegistry,
  FaultRegistryError,
  type FaultSetup,
} from "#src/faults/registry.js";
import { NO_SERVER_STATE } from "#src/faults/restore-faults.js";
import {
  type Channel,
  type RandomMessageFaults,
  SERVER_NODE,
  type WireMessage,
} from "#src/network.js";
import { CORE_STREAM_LABELS, RandomStreams } from "#src/rng.js";
import { SCRIPTED_VAULT, ScriptedRun, type ScriptedStep } from "#src/run.js";
import { Trace } from "#src/trace.js";
import { CONFIG, devicePorts, scriptedMachine, serverPorts } from "./driver-kit.js";

const ALWAYS: Odds = { numerator: 1, denominator: 1 };
const NEVER: Odds = { numerator: 0, denominator: 1 };

interface Captured {
  readonly devices: RandomDeviceFaults[];
  readonly flushes: FlushDelays[];
  readonly network: RandomMessageFaults[];
}

/** Installs one enabled fault over fake hooks, and hands back what it added and its own stream. */
function installed(registration: FaultRegistration, seed = 5) {
  const streams = new RandomStreams(seed);
  const captured: Captured = { devices: [], flushes: [], network: [] };
  const trace = new Trace({ hash: sha256, capture: true });
  const registry = new FaultRegistry(streams, {
    registrations: [registration],
    enabled: [registration.id],
  });
  const hooks: FaultHooks = {
    network: { addRandomFaults: (source) => void captured.network.push(source) },
    crashes: {
      addRandomCrashes: () => {
        throw new Error("device faults must not add plain crashes");
      },
    },
    clock: {
      addSkew: () => {
        throw new Error("device faults must not skew clocks");
      },
    },
    storage: { addFlushDelays: (source) => void captured.flushes.push(source) },
    devices: { addRandomDeviceFaults: (source) => void captured.devices.push(source) },
    now: () => 0,
    record: (kind, fields) => void trace.record(0, kind, fields),
    server: NO_SERVER_STATE,
  };
  registry.install(hooks);
  return { captured, trace, stream: streams.stream(`fault:${registration.id}`) };
}

function boundary(node: string, kind = "start"): CrashContext {
  return { node, phase: "input-received", kind, subject: null };
}

function flush(node: string, kind: string, subject: unknown = { kind }): FlushContext {
  return { node, kind, subject };
}

let nextMessage = 1;

function message(channel: Channel, from: string, to: string, sentAt = 0): WireMessage {
  return {
    id: nextMessage++,
    channel,
    from,
    to,
    connection: channel === "hint" ? `live:${to}` : `sync:${from}`,
    kind: channel === "hint" ? "hint" : "pull",
    bytes: new Uint8Array(0),
    sentAt,
  };
}

function eventsOf(trace: Trace, kind: string) {
  return trace.events.filter((event) => event.kind === kind);
}

function field(event: { readonly fields: readonly (readonly [string, unknown])[] }, key: string) {
  return event.fields.find(([name]) => name === key)?.[1];
}

// The draws each type makes, through fake hooks.

test("FR-110 T183: device-state-loss fires only at device boundaries, drawing the decision and downtime", () => {
  const { captured, stream } = installed(
    deviceStateLossFault({ odds: ALWAYS, minDownMs: 30, maxDownMs: 40 }),
  );
  assert.equal(captured.devices.length, 1);
  const source = captured.devices[0] as RandomDeviceFaults;
  assert.equal(source.id, "device-state-loss");
  assert.equal(source.decide(boundary(SERVER_NODE), 0, ["C"]), null);
  assert.equal(stream.draws, 0, "a server boundary draws nothing from device-state-loss");
  const fault = source.decide(boundary("A"), 0, []);
  assert.ok(fault !== null && fault.kind === "lose-state");
  assert.ok(fault.downMs >= 30 && fault.downMs <= 40);
  assert.equal(stream.draws, 2);

  const never = installed(deviceStateLossFault({ odds: NEVER }));
  const quiet = never.captured.devices[0] as RandomDeviceFaults;
  for (const node of ["A", SERVER_NODE, "B"])
    assert.equal(quiet.decide(boundary(node), 0, []), null);
  assert.equal(never.stream.draws, 2, "exactly one draw per device boundary when it never fires");
});

test("FR-110 T183: device-clone needs a spare, and draws which one only when there is a choice", () => {
  const { captured, stream } = installed(deviceCloneFault({ odds: ALWAYS }));
  const source = captured.devices[0] as RandomDeviceFaults;
  assert.equal(source.id, "device-clone");
  assert.equal(source.decide(boundary("A"), 0, []), null);
  assert.equal(source.decide(boundary(SERVER_NODE), 0, ["A2"]), null);
  assert.equal(stream.draws, 0, "no spare, or a server boundary, draws nothing");
  assert.deepEqual(source.decide(boundary("A"), 0, ["A2"]), { kind: "clone", target: "A2" });
  assert.equal(stream.draws, 1, "one spare is the target without a draw");
  const chosen = source.decide(boundary("A"), 0, ["A2", "A3"]);
  assert.ok(chosen !== null && chosen.kind === "clone");
  assert.ok(chosen.target === "A2" || chosen.target === "A3");
  assert.equal(stream.draws, 3);
});

test("FR-110 T183: flush-delay covers only the nodes, kinds and writes it names, and draws nothing for others", () => {
  const options: FlushDelayOptions = {
    odds: ALWAYS,
    minMs: 200,
    maxMs: 300,
    nodes: "server",
    kinds: ["commit"],
    where: ({ subject }) => (subject as { tag?: string }).tag === "entry",
  };
  const { captured, stream } = installed(flushDelayFault(options));
  assert.equal(captured.flushes.length, 1);
  const source = captured.flushes[0] as FlushDelays;
  assert.equal(source.id, "flush-delay");
  assert.equal(source.decide(flush("A", "commit", { tag: "entry" }), 0), null);
  assert.equal(source.decide(flush(SERVER_NODE, "store-content", { tag: "entry" }), 0), null);
  assert.equal(source.decide(flush(SERVER_NODE, "commit", { tag: "accept" }), 0), null);
  assert.equal(stream.draws, 0, "an uncovered write draws nothing");
  const held = source.decide(flush(SERVER_NODE, "commit", { tag: "entry" }), 0);
  assert.ok(held !== null && held >= 200 && held <= 300);
  assert.equal(stream.draws, 2);

  const devices = installed(flushDelayFault({ odds: NEVER, nodes: "devices" }));
  const quiet = devices.captured.flushes[0] as FlushDelays;
  assert.equal(quiet.decide(flush(SERVER_NODE, "commit"), 0), null);
  assert.equal(quiet.decide(flush("A", "device-commit"), 0), null);
  assert.equal(quiet.decide(flush("B", "stage-content"), 0), null);
  assert.equal(devices.stream.draws, 2, "one draw per covered device write");
});

test("FR-110 T183: live-connection-down drops one device's hints for a drawn time and nothing else", () => {
  const { captured, stream, trace } = installed(
    liveConnectionDownFault({ odds: ALWAYS, minMs: 1_000, maxMs: 1_000 }),
  );
  assert.equal(captured.network.length, 1);
  const source = captured.network[0] as RandomMessageFaults;
  assert.equal(source.id, "live-connection-down");
  assert.equal(source.decide(message("request", "B", SERVER_NODE), 0), null);
  assert.equal(source.decide(message("response", SERVER_NODE, "B"), 0), null);
  assert.equal(stream.draws, 0, "a request or response draws nothing");

  assert.deepEqual(source.decide(message("hint", SERVER_NODE, "B"), 100), { kind: "drop" });
  assert.equal(stream.draws, 2);
  const down = eventsOf(trace, "fault-live-connection-down");
  assert.equal(down.length, 1);
  assert.equal(field(down[0] as never, "device"), "B");
  assert.equal(field(down[0] as never, "until"), 1_100);

  // While B's connection is down, every hint to B is lost with no draw, on the way out and in.
  assert.deepEqual(source.decide(message("hint", SERVER_NODE, "B"), 600), { kind: "drop" });
  assert.equal(source.blocksArrival?.(message("hint", SERVER_NODE, "B"), 1_099), true);
  assert.equal(source.blocksArrival?.(message("response", SERVER_NODE, "B"), 600), false);
  assert.equal(source.blocksArrival?.(message("hint", SERVER_NODE, "A"), 600), false);
  assert.equal(stream.draws, 2);
  // A's connection is its own, and B's is back once its time is up.
  assert.deepEqual(source.decide(message("hint", SERVER_NODE, "A"), 600), { kind: "drop" });
  assert.equal(source.blocksArrival?.(message("hint", SERVER_NODE, "B"), 1_100), false);
  assert.equal(stream.draws, 4);
});

test("FR-110 T183: the device faults refuse settings that make no sense, and hooks they lack", () => {
  const badLoss: readonly DeviceStateLossOptions[] = [
    { odds: { numerator: 2, denominator: 1 } },
    { minDownMs: 0 },
    { minDownMs: 10, maxDownMs: 5 },
  ];
  for (const options of badLoss) assert.throws(() => deviceStateLossFault(options), RangeError);
  assert.throws(() => deviceCloneFault({ odds: { numerator: 1, denominator: 0 } }), RangeError);
  const badFlush: readonly FlushDelayOptions[] = [
    { odds: { numerator: -1, denominator: 2 } },
    { minMs: 0 },
    { maxMs: 1.5 },
    { nodes: "everyone" as never },
    { kinds: ["read-page" as never] },
  ];
  for (const options of badFlush) assert.throws(() => flushDelayFault(options), RangeError);
  const badLive: readonly LiveConnectionDownOptions[] = [
    { odds: { numerator: 3, denominator: 2 } },
    { minMs: 5, maxMs: 4 },
  ];
  for (const options of badLive) assert.throws(() => liveConnectionDownFault(options), RangeError);

  assert.deepEqual(
    deviceFaults().map((registration) => registration.id),
    ["device-state-loss", "device-clone", "flush-delay", "live-connection-down"],
  );

  // Hooks that predate these types do not name `devices` or `storage`, and they cannot be faked.
  for (const registration of [deviceStateLossFault(), deviceCloneFault(), flushDelayFault()]) {
    const registry = new FaultRegistry(new RandomStreams(1), {
      registrations: [registration],
      enabled: [registration.id],
    });
    assert.throws(
      () =>
        registry.install({
          network: { addRandomFaults: () => undefined },
          crashes: { addRandomCrashes: () => undefined },
          clock: { addSkew: () => undefined },
          now: () => 0,
          record: () => undefined,
          server: NO_SERVER_STATE,
        }),
      FaultRegistryError,
    );
  }
});

// flush-delay in the driver: the write is durable, and its result delivered, only when the hold ends.

const STAGED = utf8Encode("staged bytes");
const STAGED_HASH = sha256ContentHash(STAGED);

/** One device that stages content as it starts, over a store the test can read. */
function stagingDriver(faults?: FaultSetup) {
  const store = new InMemoryDeviceStore();
  const device = scriptedMachine<DeviceInput>((input) =>
    input.kind === "start" ? [{ kind: "stage-content", hash: STAGED_HASH, bytes: STAGED }] : [],
  );
  const driver = new EffectDriver({
    seed: 7,
    captureTrace: true,
    server: {
      config: CONFIG,
      machine: scriptedMachine<ServerInput>(() => []).machine,
      ports: serverPorts(),
    },
    devices: [{ id: "A", config: CONFIG, machine: device.machine, ports: devicePorts({ store }) }],
    ...(faults === undefined ? {} : { faults }),
  });
  driver.start();
  const staged = (): boolean => store.readStaged(STAGED_HASH) !== null;
  const delivered = (): boolean => device.inputs.some((input) => input.kind === "effect-result");
  return { driver, staged, delivered };
}

const HOLD_STAGING: FaultSetup = {
  registrations: [
    flushDelayFault({ odds: ALWAYS, minMs: 5_000, maxMs: 5_000, kinds: ["stage-content"] }),
  ],
  enabled: ["flush-delay"],
};

test("FR-110 T183: a held flush is not durable and its result is not delivered until the hold ends", () => {
  const plain = stagingDriver();
  plain.driver.runUntil(plain.staged);
  assert.ok(plain.driver.now <= 20, "without the fault the write lands within the effect latency");

  const { driver, staged, delivered } = stagingDriver(HOLD_STAGING);
  driver.scheduleTick(4_999);
  driver.runUntil(() => driver.now >= 4_999);
  assert.equal(staged(), false, "the held write is in no durable layer before the hold ends");
  assert.equal(delivered(), false, "the result waits for the flush");
  driver.runUntil(staged);
  assert.ok(driver.now >= 5_000 && driver.now <= 5_020);
  assert.equal(delivered(), false, "the result follows the flush, never precedes it");
  driver.run();
  assert.equal(delivered(), true);
  const held = eventsOf(driver.trace, "fault-flush-delay");
  assert.equal(held.length, 1);
  assert.equal(field(held[0] as never, "kind"), "stage-content");
  assert.equal(field(held[0] as never, "held-ms"), 5_000);
});

test("FR-110 T183: a crash while a flush is held loses the write, and the heal phase ends the fault", () => {
  const crashed = stagingDriver(HOLD_STAGING);
  crashed.driver.scheduleTick(1_000);
  crashed.driver.runUntil(() => crashed.driver.now >= 1_000);
  crashed.driver.crash("A");
  crashed.driver.run();
  assert.equal(crashed.staged(), false, "a crash before the flush loses the held write");
  assert.equal(crashed.delivered(), false);

  const healed = stagingDriver(HOLD_STAGING);
  healed.driver.endRandomCrashes();
  healed.driver.runUntil(healed.staged);
  assert.ok(healed.driver.now <= 20, "once healed, no flush is held");
  assert.equal(eventsOf(healed.driver.trace, "fault-flush-delay").length, 0);
});

// device-state-loss and device-clone in a run of the real cores.

const NOTE = "notes/a.md" as VaultPath;
const NOTE_BYTES = utf8Encode("kept in the vault");

function enable(registration: FaultRegistration): FaultSetup {
  return { registrations: [registration], enabled: [registration.id] };
}

/** A run whose device A starts with staged content and a vault file, and `spare` never starts. */
function seededRun(faults: FaultSetup, devices: readonly string[] = ["A", "B"], seed = 3) {
  const run = new ScriptedRun({
    seed,
    devices,
    deferDeviceStart: true,
    captureTrace: true,
    faults,
  });
  run.deviceDoubles("A").store.stage(STAGED_HASH, STAGED);
  run.deviceDoubles("A").vault.seedFile(NOTE, NOTE_BYTES);
  return run;
}

function stagedOn(run: ScriptedRun, device: string): readonly string[] {
  const found = run.truth().devices.find((candidate) => candidate.device === device);
  return (found?.staged ?? []).map((item) => item.contentHash);
}

test("FR-110 T183: device-state-loss crashes the device and destroys its store, keeping its vault and identity", () => {
  const run = seededRun(
    enable(deviceStateLossFault({ odds: ALWAYS, minDownMs: 60_000, maxDownMs: 60_000 })),
  );
  const token = run.tokenOf("A");
  assert.deepEqual(stagedOn(run, "A"), [STAGED_HASH]);
  run.apply({ kind: "start-device", device: "A" });
  run.apply({ kind: "settle-until", condition: { kind: "node-down", node: "A" } });

  // It fired at A's first boundary: the start that `start-device` delivered.
  const lost = eventsOf(run.driver.trace, "fault-device-state-loss");
  assert.equal(lost.length, 1);
  assert.equal(field(lost[0] as never, "node"), "A");
  assert.equal(field(lost[0] as never, "restart-at"), run.driver.now + 60_000);
  assert.equal(run.driver.isUp("A"), false);
  assert.equal(run.driver.incarnationOf("A"), 1);
  assert.deepEqual(stagedOn(run, "A"), [], "the store is destroyed");
  assert.deepEqual(run.localBytes("A", NOTE), NOTE_BYTES, "the vault stays");
  assert.equal(run.tokenOf("A"), token, "the identity stays");
  const destroyed = run.ledger.log.storesDestroyed;
  assert.equal(destroyed.length, 1);
  assert.equal(destroyed[0]?.device, "A");
  assert.deepEqual(destroyed[0]?.storeHashes, [STAGED_HASH]);
  assert.deepEqual(
    destroyed[0]?.localFiles.map((file) => [file.path, file.contentHash]),
    [[NOTE, sha256ContentHash(NOTE_BYTES)]],
  );
  // B was never started, so no boundary of B was asked.
  assert.equal(run.driver.incarnationOf("B"), 0);
  assert.equal(run.driver.streams.stream("fault:device-state-loss").draws, 2);

  // The driver restarts A when its downtime is up, from the empty store.
  run.apply({ kind: "settle-until", condition: { kind: "node-up", node: "A" } });
  assert.equal(run.driver.incarnationOf("A"), 2);
});

test("FR-110 T183: device-clone copies a device's store, vault and identity onto a spare, which starts", () => {
  const run = seededRun(enable(deviceCloneFault({ odds: ALWAYS })), ["A", "A2"]);
  const token = run.tokenOf("A");
  assert.equal(token, run.auth.tokenFor("A", SCRIPTED_VAULT));
  assert.equal(run.tokenOf("A2"), run.auth.tokenFor("A2", SCRIPTED_VAULT));
  assert.notEqual(run.tokenOf("A2"), token, "each device starts with its own identity");
  run.apply({ kind: "start-device", device: "A" });
  run.apply({ kind: "settle-until", condition: { kind: "node-up", node: "A2" } });

  const cloned = eventsOf(run.driver.trace, "fault-device-clone");
  assert.equal(cloned.length, 1);
  assert.equal(field(cloned[0] as never, "node"), "A");
  assert.equal(field(cloned[0] as never, "target"), "A2");
  assert.equal(run.driver.isUp("A"), true, "the device itself keeps running");
  assert.equal(run.driver.incarnationOf("A2"), 1, "the spare starts as a second instance");
  assert.equal(run.tokenOf("A2"), token, "the clone carries the same identity");
  assert.deepEqual(stagedOn(run, "A2"), [STAGED_HASH], "the clone holds a copy of the store");
  assert.deepEqual(run.localBytes("A2", NOTE), NOTE_BYTES, "and of the vault");
  assert.ok(
    run.ledger.log.saves.some(
      (save) =>
        save.device === "A2" &&
        save.path === NOTE &&
        save.contentHash === sha256ContentHash(NOTE_BYTES),
    ),
    "the ledger records each copied file as one the clone's vault held when it started",
  );
  // The store is a copy, not a shared disk: what A2 changes later never reaches A.
  run
    .deviceDoubles("A2")
    .store.stage(sha256ContentHash(utf8Encode("only A2")), utf8Encode("only A2"));
  assert.deepEqual(stagedOn(run, "A"), [STAGED_HASH]);

  // With no spare left, no boundary draws again.
  const draws = run.driver.streams.stream("fault:device-clone").draws;
  assert.equal(draws, 1);
  run.apply({ kind: "advance", ms: 1_000 });
  assert.equal(run.driver.streams.stream("fault:device-clone").draws, 1);
  assert.equal(eventsOf(run.driver.trace, "fault-device-clone").length, 1);
});

test("FR-110 T183: a lost state and a clone land at the same moment for the same seed", () => {
  const steps: readonly ScriptedStep[] = [
    { kind: "start-device", device: "A" },
    { kind: "start-device", device: "B" },
    { kind: "advance", ms: 2_000 },
  ];
  const faults: FaultSetup = {
    registrations: [
      deviceStateLossFault({ odds: { numerator: 1, denominator: 8 }, minDownMs: 500 }),
      deviceCloneFault({ odds: { numerator: 1, denominator: 8 } }),
    ],
    enabled: ["device-state-loss", "device-clone"],
  };
  const moments = (seed: number) => {
    const run = seededRun(faults, ["A", "B", "C"], seed);
    for (const step of steps) run.apply(step);
    return {
      digest: run.driver.trace.digest,
      events: run.driver.trace.events
        .filter((event) => event.kind.startsWith("fault-device-"))
        .map((event) => `${event.time}:${event.kind}:${String(field(event, "node"))}`),
    };
  };
  const first = moments(11);
  const again = moments(11);
  assert.deepEqual(again, first);
  assert.ok(first.events.length > 0, "the seed must reach at least one device fault");
});

// SP-221: registered but disabled, the four types change nothing.

function scripted(faults?: FaultSetup) {
  const run = new ScriptedRun({
    seed: 1,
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
  return { result, draws };
}

test("FR-110 T183 SP-221: registered but disabled device faults change nothing about a run", () => {
  const baseline = scripted();
  const registered = scripted({ registrations: deviceFaults() });
  assert.equal(registered.result.status, baseline.result.status);
  assert.equal(registered.result.traceDigest, baseline.result.traceDigest);
  assert.equal(registered.result.finalStateDigest, baseline.result.finalStateDigest);
  assert.equal(registered.result.steps, baseline.result.steps);
  assert.deepEqual(registered.draws, baseline.draws);
});
