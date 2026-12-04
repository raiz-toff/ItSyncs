import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@obsidockd/protocol";
import { networkFaults } from "#src/faults/network-faults.js";
import {
  FAULT_IDS,
  type FaultContext,
  type FaultHooks,
  type FaultRegistration,
  FaultRegistry,
  FaultRegistryError,
  type FaultSetup,
} from "#src/faults/registry.js";
import { NO_SERVER_STATE } from "#src/faults/restore-faults.js";
import { CORE_STREAM_LABELS, DisabledStreamError, RandomStreams } from "#src/rng.js";
import { Trace } from "#src/trace.js";
import { HonestWorld } from "./honest-kit.js";

function hooks(trace = new Trace({ hash: sha256, capture: true })) {
  const added: string[] = [];
  const value: FaultHooks = {
    network: { addRandomFaults: (source) => void added.push(source.id) },
    crashes: { addRandomCrashes: (source) => void added.push(source.id) },
    clock: { addSkew: (source) => void added.push(source.id) },
    now: () => 0,
    record: (kind, fields) => void trace.record(0, kind, fields),
    server: NO_SERVER_STATE,
  };
  return { hooks: value, added, trace };
}

/** A fault type that fails the test if the registry ever installs it. */
function mustNotInstall(id: string): FaultRegistration {
  return {
    id,
    install: () => {
      throw new Error(`fault ${id} was installed while disabled`);
    },
  };
}

/** Two devices editing in turn, with real traffic through the kernel's network. */
function scripted(faults?: FaultSetup) {
  const world = new HonestWorld(["A", "B"], faults === undefined ? {} : { faults });
  world.save("A", "notes/a.md", "one");
  world.settle();
  world.catchUp();
  world.save("B", "notes/a.md", "two");
  world.settle();
  const result = world.finish();
  const { run } = world;
  const draws = Object.fromEntries(
    CORE_STREAM_LABELS.map((label) => [label, run.driver.streams.stream(label).draws]),
  );
  return { run, result, draws };
}

test("T178 FR-114: the registry knows the 16 fault types this feature registers", () => {
  assert.equal(FAULT_IDS.length, 16);
  assert.equal(new Set(FAULT_IDS).size, 16);
});

test("T178 FR-114: each registered type gets its own fault:<id> stream, disabled unless enabled", () => {
  const streams = new RandomStreams(7);
  const registry = new FaultRegistry(streams, {
    registrations: [mustNotInstall("message-loss"), mustNotInstall("later-feature-fault")],
    enabled: ["message-loss"],
  });
  assert.deepEqual(streams.labels(), ["fault:message-loss", "fault:later-feature-fault"]);
  assert.deepEqual(registry.ids(), ["message-loss", "later-feature-fault"]);
  assert.deepEqual(registry.enabledIds(), ["message-loss"]);
  assert.equal(streams.stream("fault:message-loss").enabled, true);
  assert.equal(streams.stream("fault:later-feature-fault").enabled, false);
  assert.throws(
    () => streams.stream("fault:later-feature-fault").nextUint32(),
    DisabledStreamError,
  );
  assert.equal(registry.isEnabled("later-feature-fault"), false);
});

test("T178 FR-114: a disabled type is never installed, and an enabled one is installed once with its own stream", () => {
  const streams = new RandomStreams(11);
  const seen: FaultContext[] = [];
  const enabled = (id: string): FaultRegistration => ({
    id,
    install: (context) => void seen.push(context),
  });
  const registry = new FaultRegistry(streams, {
    registrations: [enabled("first"), mustNotInstall("off"), enabled("second")],
    enabled: ["second", "first"],
  });
  const { hooks: given, trace } = hooks();
  registry.install(given);

  // Registration order, not the order the IDs were enabled in.
  assert.deepEqual(
    seen.map((context) => context.id),
    ["first", "second"],
  );
  assert.equal(seen[0]?.random, streams.stream("fault:first"));
  assert.equal(seen[1]?.random, streams.stream("fault:second"));
  assert.equal(seen[0]?.network, given.network);
  assert.deepEqual(
    trace.events.map((event) => [event.kind, event.fields]),
    [
      ["fault-enabled", [["fault", "first"]]],
      ["fault-enabled", [["fault", "second"]]],
    ],
  );
  assert.throws(() => registry.install(given), FaultRegistryError);
});

test("T178 FR-114: enabling a fault type leaves every other stream's values unchanged", () => {
  const plain = new RandomStreams(23);
  for (const label of CORE_STREAM_LABELS) plain.register(label);
  const faulted = new RandomStreams(23);
  for (const label of CORE_STREAM_LABELS) faulted.register(label);
  const registry = new FaultRegistry(faulted, {
    registrations: [
      {
        id: "greedy",
        // Draws heavily from its own stream as it is installed.
        install: ({ random }) => {
          for (let draw = 0; draw < 100; draw++) random.nextUint32();
        },
      },
    ],
    enabled: ["greedy"],
  });
  registry.install(hooks().hooks);
  for (const label of CORE_STREAM_LABELS) {
    const expected = Array.from({ length: 8 }, () => plain.stream(label).nextUint32());
    const actual = Array.from({ length: 8 }, () => faulted.stream(label).nextUint32());
    assert.deepEqual(actual, expected, `stream ${label}`);
  }
});

test("T178 FR-114: a setup the registry cannot honour is refused", () => {
  const off = (id: string) => mustNotInstall(id);
  assert.throws(
    () => new FaultRegistry(new RandomStreams(1), { registrations: [off("a"), off("a")] }),
    FaultRegistryError,
  );
  assert.throws(
    () => new FaultRegistry(new RandomStreams(1), { registrations: [off("Bad_Id")] }),
    FaultRegistryError,
  );
  assert.throws(
    () => new FaultRegistry(new RandomStreams(1), { registrations: [off("a")], enabled: ["b"] }),
    FaultRegistryError,
  );
  const registry = new FaultRegistry(new RandomStreams(1));
  registry.install(hooks().hooks);
  assert.throws(() => registry.register(off("late")), FaultRegistryError);
});

test("SP-221 T178: a registered but disabled fault type changes nothing about a run", () => {
  const baseline = scripted();
  const registered = scripted({
    registrations: [...networkFaults(), mustNotInstall("later-feature-fault")],
  });
  assert.equal(baseline.result.status, "passed");
  assert.equal(registered.result.status, "passed");
  assert.equal(registered.result.traceDigest, baseline.result.traceDigest);
  assert.equal(registered.result.finalStateDigest, baseline.result.finalStateDigest);
  assert.equal(registered.result.steps, baseline.result.steps);
  assert.deepEqual(registered.draws, baseline.draws);
  assert.deepEqual(registered.run.driver.faults.enabledIds(), []);
  for (const id of registered.run.driver.faults.ids()) {
    assert.equal(registered.run.driver.streams.stream(`fault:${id}`).draws, 0);
  }
});

test("SP-221 T178: an enabled fault type that does nothing leaves the run's events unchanged", () => {
  const baseline = scripted();
  const idle = scripted({
    registrations: [{ id: "later-feature-fault", install: () => undefined }],
    enabled: ["later-feature-fault"],
  });
  assert.equal(idle.result.status, "passed");
  // Only the `fault-enabled` entry differs, so the final state and every stream are the same.
  assert.equal(idle.result.finalStateDigest, baseline.result.finalStateDigest);
  assert.equal(idle.result.steps, baseline.result.steps);
  assert.deepEqual(idle.draws, baseline.draws);
});
