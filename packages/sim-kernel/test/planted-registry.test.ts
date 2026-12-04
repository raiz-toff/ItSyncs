/**
 * T248: the planted-fault framework. A planted fault is a wrapper at the boundary of a real
 * machine: it changes, swallows or adds inputs and effects there, keeps its state beside the
 * machine's, and needs no hook in any production package.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Machine, MachineConfig, VaultPath } from "@obsidockd/protocol";
import { utf8Encode } from "@obsidockd/protocol";
import { PLANTED_FAULTS, PLANTED_REGISTRY, plantedFault, runPlanted } from "#src/planted/index.js";
import {
  type PlantedFault,
  PlantedFaultError,
  plantedDevice,
  plantedMachine,
  plantedRegistry,
  plantedRunOptions,
  plantedServer,
  reportedKinds,
  runPlantedFault,
} from "#src/planted/registry.js";
import { PLANTED_FAULT_IDS, runScripted, ScriptedRun, type ScriptedSchedule } from "#src/run.js";
import { CONFIG } from "./driver-kit.js";

const PATH = "notes/a.md" as VaultPath;

/** One save, synced to a second device. */
const SAVE_AND_SYNC: ScriptedSchedule = {
  devices: ["A", "B"],
  steps: [
    { kind: "settle" },
    { kind: "save", device: "A", path: PATH, content: utf8Encode("one"), derived: "local" },
    { kind: "settle" },
  ],
};

/** A toy machine that counts its inputs and emits one effect per input. */
interface Toy {
  readonly phase: { readonly kind: string };
  readonly seen: readonly string[];
  readonly next: number;
}
type ToyInput = { readonly kind: string };
type ToyEffect = { readonly id: number; readonly kind: string };
const toy: Machine<Toy, ToyInput, ToyEffect, null> = {
  start: () => ({ phase: { kind: "running" }, seen: [], next: 1 }),
  step: (state, input) => ({
    state: { ...state, seen: [...state.seen, input.kind], next: state.next + 1 },
    effects: [{ id: state.next, kind: `after-${input.kind}` }],
  }),
};

describe("the wrapper", () => {
  test("with no hooks it passes every input and effect through, and exposes the phase", () => {
    const machine = plantedMachine(toy, { initial: 0 });
    const started = machine.start(CONFIG as MachineConfig);
    assert.deepEqual(started.phase, { kind: "running" });
    const step = machine.step(started, { kind: "ping" }, null);
    assert.deepEqual(step.effects, [{ id: 1, kind: "after-ping" }]);
    assert.deepEqual(step.state.inner.seen, ["ping"]);
    assert.equal(step.state.planted, 0);
  });

  test("an input hook rewrites or swallows an input, and may emit effects of its own", () => {
    const machine = plantedMachine(toy, {
      initial: 0,
      input: (count: number, input: ToyInput) =>
        input.kind === "drop"
          ? { planted: count + 1, input: null, emit: [{ id: 99, kind: "own" }] }
          : { planted: count, input: { kind: `${input.kind}!` } },
    });
    const start = machine.start(CONFIG as MachineConfig);
    const dropped = machine.step(start, { kind: "drop" }, null);
    assert.deepEqual(dropped.effects, [{ id: 99, kind: "own" }]);
    assert.deepEqual(dropped.state.inner.seen, [], "the real machine never saw it");
    assert.equal(dropped.state.planted, 1);
    const rewritten = machine.step(dropped.state, { kind: "ping" }, null);
    assert.deepEqual(rewritten.state.inner.seen, ["ping!"]);
  });

  test("an effects hook replaces effects and feeds the machine inputs of its own at once", () => {
    const machine = plantedMachine(toy, {
      initial: false,
      effects: (fed: boolean, effects: readonly ToyEffect[]) =>
        fed
          ? { planted: true, effects }
          : { planted: true, effects: [], feed: [{ kind: "answer" }] },
    });
    const step = machine.step(machine.start(CONFIG as MachineConfig), { kind: "ask" }, null);
    assert.deepEqual(step.state.inner.seen, ["ask", "answer"]);
    assert.deepEqual(
      step.effects,
      [{ id: 2, kind: "after-answer" }],
      "the first effect was swallowed",
    );
  });

  test("a hook that feeds without end is a bug in the fault", () => {
    const machine = plantedMachine(toy, {
      initial: 0,
      effects: (count: number, effects: readonly ToyEffect[]) => ({
        planted: count,
        effects,
        feed: [{ kind: "again" }],
      }),
    });
    assert.throws(
      () => machine.step(machine.start(CONFIG as MachineConfig), { kind: "go" }, null),
      PlantedFaultError,
    );
  });

  test("the wrapper's state starts again with the machine, as after a crash", () => {
    const machine = plantedMachine(toy, {
      initial: 0,
      input: (count: number, input: ToyInput) => ({ planted: count + 1, input }),
    });
    const once = machine.step(machine.start(CONFIG as MachineConfig), { kind: "x" }, null);
    assert.equal(once.state.planted, 1);
    assert.equal(machine.start(CONFIG as MachineConfig).planted, 0);
  });

  test("the real machines wrapped with no hooks run a schedule exactly as the real machines do", () => {
    const real = runScripted(SAVE_AND_SYNC);
    const run = new ScriptedRun({
      devices: ["A", "B"],
      serverMachine: plantedServer({ initial: null }),
      deviceMachine: plantedDevice({ initial: null }),
      twin: true,
    });
    for (const step of SAVE_AND_SYNC.steps) run.apply(step);
    const wrapped = run.finish();
    assert.equal(wrapped.status, "passed");
    assert.equal(wrapped.traceDigest, real.traceDigest);
    assert.equal(wrapped.finalStateDigest, real.finalStateDigest);
  });
});

/** A fault for the registry tests: the device drops the first pull page it is given. */
const DROP_FIRST_PAGE: PlantedFault = {
  id: "skip-journal-entry",
  invariants: ["INV-1"],
  test: "registry test",
  mechanism: "drops the entries of every pull page",
  schedule: SAVE_AND_SYNC,
  device: () =>
    plantedDevice<null>({
      initial: null,
      input: (planted, input) =>
        input.kind === "response" && input.response.kind === "pull-page"
          ? { planted, input: { ...input, response: { ...input.response, entries: [] } } }
          : { planted, input },
    }),
};

describe("the registry", () => {
  test("each fault is registered once, wraps a machine and declares an invariant", () => {
    assert.equal(plantedRegistry([DROP_FIRST_PAGE]).get("skip-journal-entry"), DROP_FIRST_PAGE);
    assert.throws(() => plantedRegistry([DROP_FIRST_PAGE, DROP_FIRST_PAGE]), /twice/);
    const { device: _device, ...bare } = DROP_FIRST_PAGE;
    assert.throws(() => plantedRegistry([bare]), /wraps no machine/);
    assert.throws(() => plantedRegistry([{ ...DROP_FIRST_PAGE, invariants: [] }]), /no invariant/);
  });

  test("a fault's run with the wrapper fails and the same schedule without it passes", () => {
    const faulted = runPlantedFault(DROP_FIRST_PAGE);
    assert.deepEqual(reportedKinds(faulted), ["INV-1"]);
    assert.equal(faulted.seed, 1, "the result reports the seed");
    assert.ok(faulted.decisionLog, "a failed run keeps its decision log");
    const clean = runPlantedFault(DROP_FIRST_PAGE, { fault: false });
    assert.equal(clean.status, "passed");
  });

  test("the run options carry the wrapper only with the fault, and both runs keep the twin", () => {
    const withFault = plantedRunOptions(DROP_FIRST_PAGE, SAVE_AND_SYNC);
    assert.ok(withFault.deviceMachine);
    assert.equal(withFault.serverMachine, undefined);
    assert.equal(withFault.twin, true);
    const without = plantedRunOptions(DROP_FIRST_PAGE, SAVE_AND_SYNC, { fault: false });
    assert.equal(without.deviceMachine, undefined);
    assert.equal(without.twin, true);
  });
});

describe("no hook in any production package", () => {
  // From packages/sim-kernel/dist/test to packages.
  const packages = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return path.endsWith(".ts") ? [path] : [];
    });

  for (const name of ["protocol", "device-core", "server-core"]) {
    test(`${name} names no planted fault`, () => {
      const root = join(packages, name, "src");
      for (const file of sources(root)) {
        assert.doesNotMatch(readFileSync(file, "utf8"), /planted/i, file);
      }
    });
  }
});

describe("the built faults", () => {
  /**
   * Simulation-kernel section 6: each fault and the invariants it must break, the contract's first,
   * then those it breaks inherently (contract table of 2026-11-22).
   */
  const CONTRACT: Readonly<Record<string, readonly string[]>> = {
    "skip-journal-entry": ["INV-1"],
    "ignore-history-check": ["INV-1"],
    "ack-before-flush": ["INV-2"],
    "seen-not-durable": ["INV-2", "INV-7"],
    "missing-becomes-delete": ["INV-3"],
    "accept-invalid-merge": ["INV-4"],
    "ignore-operation-record": ["INV-5"],
    "reuse-sequence": ["INV-6"],
    "clear-on-timeout": ["INV-7"],
    "lose-latest-on-recovery": ["INV-7"],
    "record-rejected-nonce": ["INV-8"],
    "order-by-device-time": ["INV-9"],
    "discard-device-version": ["INV-10", "INV-1", "INV-2", "INV-7"],
    "base-from-move-result": ["INV-11"],
    "stale-base-revive": ["INV-11"],
    "unserialised-owner-action": ["INV-12", "INV-3"],
  };

  test("every contract fault is registered, with the contract's invariants", () => {
    assert.deepEqual(
      [...PLANTED_FAULT_IDS].filter((id) => !PLANTED_REGISTRY.has(id)),
      [],
    );
    for (const fault of PLANTED_FAULTS) {
      assert.deepEqual(fault.invariants, CONTRACT[fault.id] ?? [], fault.id);
      const extra = Object.keys(fault.alsoBreaks ?? {}).sort();
      assert.deepEqual(extra, [...fault.invariants.slice(1)].sort(), `${fault.id} says why`);
    }
    assert.equal(plantedFault("clear-on-timeout").id, "clear-on-timeout");
    assert.throws(() => plantedFault("nothing" as never), /no planted fault/);
  });

  test("each fault states its scenario and mechanism, and wraps only machines", () => {
    for (const fault of PLANTED_FAULTS) {
      assert.match(fault.test, /^(SP-\d{3}|kernel test)$/, fault.id);
      assert.ok(fault.mechanism.length > 0, fault.id);
      assert.ok(fault.schedule.steps.length > 0, fault.id);
      assert.equal(fault.schedule.declared, undefined, `${fault.id} stops at no violation`);
    }
  });

  test("runPlanted runs a fault by its ID", () => {
    const result = runPlanted("skip-journal-entry");
    assert.deepEqual(reportedKinds(result), ["INV-1"]);
  });
});
