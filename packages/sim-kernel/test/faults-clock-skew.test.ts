import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@obsidockd/protocol";
import { DeviceClocks } from "#src/clocks.js";
import { clockSkewFault, skewAt, TEN_YEARS_MS } from "#src/faults/clock-skew.js";
import type { Odds } from "#src/faults/network-faults.js";
import { type FaultRegistration, FaultRegistry, type FaultSetup } from "#src/faults/registry.js";
import { NO_SERVER_STATE } from "#src/faults/restore-faults.js";
import { CORE_STREAM_LABELS, type RandomStream, RandomStreams } from "#src/rng.js";
import { Trace } from "#src/trace.js";
import { HonestWorld } from "./honest-kit.js";

const ALWAYS: Odds = { numerator: 1, denominator: 1 };
const NEVER: Odds = { numerator: 0, denominator: 1 };

/** Device clocks with fault types installed through the registry, as the driver installs them. */
function harness(seed: number, registrations: readonly FaultRegistration[], enabled = true) {
  const streams = new RandomStreams(seed);
  for (const label of CORE_STREAM_LABELS) streams.register(label);
  const trace = new Trace({ hash: sha256, capture: true });
  const clocks = new DeviceClocks();
  const registry = new FaultRegistry(streams, {
    registrations,
    enabled: enabled ? registrations.map((registration) => registration.id) : [],
  });
  registry.install({
    network: {
      addRandomFaults: () => {
        throw new Error("clock-skew must not touch the network");
      },
    },
    crashes: {
      addRandomCrashes: () => {
        throw new Error("clock-skew must not add crashes");
      },
    },
    clock: clocks,
    now: () => 0,
    record: (kind, fields) => void trace.record(0, kind, fields),
    server: NO_SERVER_STATE,
  });
  const skews = () =>
    trace.events
      .filter((event) => event.kind === "fault-clock-skew")
      .map((event) => Object.fromEntries(event.fields));
  return { streams, trace, clocks, skews };
}

/** The first seed whose `fault:clock-skew` draws match `pattern`. */
function seedWhere(pattern: (random: RandomStream) => boolean): number {
  for (let seed = 1; seed < 10_000; seed++) {
    if (pattern(new RandomStreams(seed).register("fault:clock-skew"))) return seed;
  }
  throw new Error("no seed draws the pattern");
}

test("T181 FR-110: clock-skew sets each device's clock up to 10 years out, drawn once per device", () => {
  const { clocks, skews, streams } = harness(5, [clockSkewFault()]);
  const first = clocks.skewMs("A", 1_000);
  assert.ok(Math.abs(first) <= TEN_YEARS_MS, `skew ${first} is within 10 years`);
  const drawsAfterA = streams.stream("fault:clock-skew").draws;
  assert.ok(drawsAfterA >= 2, "an offset and a direction were drawn");
  clocks.skewMs("A", 1_000);
  clocks.skewMs("A", 9_000);
  assert.equal(streams.stream("fault:clock-skew").draws, drawsAfterA, "A's clock is drawn once");
  clocks.skewMs("B", 2_000);
  assert.ok(streams.stream("fault:clock-skew").draws > drawsAfterA, "B's clock is its own");
  assert.deepEqual(
    skews().map((skew) => skew.device),
    ["A", "B"],
    "each draw is recorded in the trace",
  );
  for (const label of CORE_STREAM_LABELS) {
    assert.equal(streams.stream(label).draws, 0, `nothing drawn from ${label}`);
  }
});

test("T181 FR-110: clock-skew reaches both extremes, plus and minus 10 years", () => {
  // The first draw picks ahead (0), behind (1) or between (2).
  const ahead = seedWhere((random) => random.nextInRange(0, 2) === 0 && !random.chance(1, 2));
  const behind = seedWhere((random) => random.nextInRange(0, 2) === 1 && !random.chance(1, 2));
  const plus = harness(ahead, [clockSkewFault()]);
  assert.equal(plus.clocks.skewMs("A", 0), TEN_YEARS_MS);
  assert.equal(plus.clocks.readingMs("A", 50_000), 50_000 + TEN_YEARS_MS);
  const minus = harness(behind, [clockSkewFault()]);
  assert.equal(minus.clocks.skewMs("A", 0), -TEN_YEARS_MS);
  assert.equal(minus.clocks.readingMs("A", 50_000), 50_000 - TEN_YEARS_MS);
  assert.equal(TEN_YEARS_MS, 315_576_000_000);
});

test("T181 FR-110: clock-skew picks offsets between the extremes in whole seconds", () => {
  const between = seedWhere((random) => random.nextInRange(0, 2) === 2);
  const { clocks, skews } = harness(between, [clockSkewFault({ backwardsOdds: NEVER })]);
  const skew = clocks.skewMs("A", 0);
  assert.equal(Math.abs(skew) % 1000, 0);
  assert.ok(Math.abs(skew) <= TEN_YEARS_MS);
  assert.deepEqual(skews(), [{ device: "A", offset: skew, backwards: false }]);
});

test("T181 FR-110: a clock that runs backwards falls as virtual time rises", () => {
  const { clocks, skews } = harness(9, [
    clockSkewFault({ maxOffsetMs: 60_000, backwardsOdds: ALWAYS }),
  ]);
  const at1000 = clocks.readingMs("A", 1_000);
  const at4000 = clocks.readingMs("A", 4_000);
  const at4500 = clocks.readingMs("A", 4_500);
  assert.equal(at4000, at1000 - 3_000);
  assert.equal(at4500, at1000 - 3_500);
  const [record] = skews();
  assert.equal(record?.backwards, true);
  assert.equal(at1000, 1_000 + Number(record?.offset), "the first reading is the offset time");
  assert.equal(skewAt({ offsetMs: 0, backwards: true, sinceMs: 0 }, 10), -20);
  assert.equal(skewAt({ offsetMs: 7, backwards: false, sinceMs: 0 }, 10), 7);
});

test("T181 FR-110: the same seed skews the same clocks", () => {
  const read = (seed: number) => {
    const { clocks } = harness(seed, [clockSkewFault()]);
    return ["A", "B", "C"].map((device) => clocks.readingMs(device, 777));
  };
  assert.deepEqual(read(42), read(42));
  assert.notDeepEqual(read(42), read(43));
});

test("T181 FR-114: a registered but disabled clock-skew changes no clock and draws nothing", () => {
  const { clocks, streams, trace } = harness(5, [clockSkewFault()], false);
  assert.equal(clocks.skewMs("A", 123), 0);
  assert.equal(clocks.readingMs("B", 456), 456);
  assert.equal(streams.stream("fault:clock-skew").enabled, false);
  assert.equal(trace.events.length, 0);
});

test("T181 FR-110: clock-skew rejects options it cannot honour", () => {
  assert.throws(() => clockSkewFault({ maxOffsetMs: 0 }), RangeError);
  assert.throws(() => clockSkewFault({ maxOffsetMs: 1_500 }), RangeError);
  assert.throws(() => clockSkewFault({ maxOffsetMs: 2 ** 32 * 1000 }), RangeError);
  assert.throws(
    () => clockSkewFault({ backwardsOdds: { numerator: 2, denominator: 1 } }),
    RangeError,
  );
  assert.throws(
    () => clockSkewFault({ backwardsOdds: { numerator: 0, denominator: 0 } }),
    RangeError,
  );
});

test("T181: the device clocks reject a source that gives no safe integer", () => {
  const clocks = new DeviceClocks();
  clocks.addSkew({ id: "broken", skewMs: () => 0.5 });
  assert.throws(() => clocks.skewMs("A", 0), RangeError);
});

// A whole run, with clock-skew enabled.

/** Two devices create, edit, rename and delete through the kernel's doubles and network. */
function workload(faults?: FaultSetup) {
  const world = new HonestWorld(["A", "B"], faults === undefined ? {} : { faults });
  world.save("A", "notes/a.md", "one");
  world.save("B", "notes/b.md", "other");
  world.settle();
  world.catchUp();
  world.run.apply({ kind: "advance", ms: 60_000 });
  world.save("B", "notes/a.md", "two");
  world.settle();
  world.catchUp();
  world.rename("A", "notes/b.md", "archive/b.md");
  world.settle();
  world.catchUp();
  world.run.apply({ kind: "advance", ms: 3_600_000 });
  world.remove("B", "archive/b.md");
  world.settle();
  const result = world.finish();
  const { run } = world;
  const draws = Object.fromEntries(
    CORE_STREAM_LABELS.map((label) => [label, run.driver.streams.stream(label).draws]),
  );
  return { run, result, draws };
}

test("T181 FR-008 FR-110: devices with clocks 10 years out or running backwards reach the same journal, traffic and final state", () => {
  const steady = workload();
  assert.equal(steady.result.status, "passed");
  const settings: readonly { readonly name: string; readonly backwardsOdds: Odds }[] = [
    { name: "offset", backwardsOdds: NEVER },
    { name: "backwards", backwardsOdds: ALWAYS },
  ];
  for (const { name, backwardsOdds } of settings) {
    const skewed = workload({
      registrations: [clockSkewFault({ backwardsOdds })],
      enabled: ["clock-skew"],
    });
    assert.deepEqual(skewed.result.violations, [], `${name}: every invariant holds`);
    assert.equal(skewed.result.status, "passed");
    const skewDraws = skewed.run.driver.streams.stream("fault:clock-skew").draws;
    assert.ok(skewDraws >= 4, `${name}: both device clocks were read and skewed`);
    for (const device of ["A", "B"]) {
      const vault = skewed.run.deviceDoubles(device).vault;
      const virtual = skewed.run.driver.now;
      assert.ok(Math.abs(vault.nowMs() - virtual) > 1_000, `${name}: ${device}'s clock is out`);
    }
    assert.equal(skewed.result.finalStateDigest, steady.result.finalStateDigest, name);
    assert.equal(skewed.result.steps, steady.result.steps, name);
    assert.deepEqual(skewed.run.wire, steady.run.wire, `${name}: the same traffic`);
    assert.equal(skewed.run.head(), steady.run.head(), `${name}: the same journal head`);
    assert.deepEqual(skewed.draws, steady.draws, `${name}: clock-skew shifts no other draw`);
  }
});
