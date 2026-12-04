import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceInput } from "@obsidockd/device-core";
import { InMemoryDeviceStore } from "@obsidockd/device-core/testing";
import { type Response, sha256ContentHash, toSeq } from "@obsidockd/protocol";
import type { ServerInput, ServerStore } from "@obsidockd/server-core";
import {
  AcceptAllAuth,
  InMemoryServerStore,
  ScriptedRestoreEvidence,
} from "@obsidockd/server-core/testing";
import { AmbientAccessError } from "#src/ambient-guard.js";
import {
  type DevicePorts,
  DriverRuleError,
  DriverUsageError,
  type DriverViolation,
  EffectDriver,
  type EffectDriverOptions,
  type ServerPorts,
} from "#src/driver.js";
import { liveConnectionId, SERVER_NODE } from "#src/network.js";
import {
  CONFIG,
  devicePorts,
  type EffectBody,
  EPOCH,
  hint,
  kindsOf,
  pullRequest,
  rejection,
  type ScriptedState,
  scriptedMachine,
  serverPorts,
  VAULT,
} from "./driver-kit.js";

const DEVICE = "A";
const FILE = "file-1";
const SLOW = { minMs: 100, maxMs: 100 };
const FIXED = { minMs: 10, maxMs: 10 };

type ServerReact = (input: ServerInput) => readonly EffectBody[];
type DeviceReact = (input: DeviceInput) => readonly EffectBody[];

const idleDevice: DeviceReact = () => [];
const idleServer: ServerReact = () => [];

function write(kind: string, body: EffectBody = {}): EffectBody {
  return { kind, lane: "write", ...body };
}

function onStart(effects: readonly EffectBody[]): ServerReact {
  return (input) => (input.kind === "start" ? effects : []);
}

/** A commit that names `named` in its `expect` and changes `changed`. */
function commitEffect(changed: readonly string[], named: readonly string[]): EffectBody {
  return write("commit", {
    transaction: {
      vault: VAULT,
      expect: {
        head: toSeq(0n),
        files: named.map((file) => ({ file, latestRevision: "absent" })),
      },
      files: changed.map((fileId) => ({ fileId })),
    },
  });
}

function fakeStore(methods: Record<string, (...args: never[]) => unknown>): ServerStore {
  return methods as unknown as ServerStore;
}

interface Setup {
  readonly server?: ServerReact;
  readonly device?: DeviceReact;
  readonly serverPorts?: Partial<ServerPorts>;
  readonly devicePorts?: Partial<DevicePorts>;
  readonly options?: Partial<EffectDriverOptions>;
}

function setup(given: Setup = {}) {
  const server = scriptedMachine<ServerInput>(given.server ?? idleServer);
  const device = scriptedMachine<DeviceInput>(given.device ?? idleDevice);
  const driver = new EffectDriver({
    seed: 1,
    server: { config: CONFIG, machine: server.machine, ports: serverPorts(given.serverPorts) },
    devices: [
      {
        id: DEVICE,
        config: CONFIG,
        machine: device.machine,
        ports: devicePorts(given.devicePorts),
      },
    ],
    ...given.options,
  });
  driver.start();
  return { driver, server, device };
}

function assertViolation(run: () => unknown, violation: DriverViolation, pattern?: RegExp): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof DriverRuleError, `expected a rule error, got ${String(error)}`);
    assert.equal(error.violation, violation);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

// Rule M3: a durable effect leaves alone.

test("M3: a step that emits a durable effect with a read is refused", () => {
  const { driver } = setup({
    server: onStart([write("read-pending", { vault: VAULT }), commitEffect([], [])]),
  });
  assertViolation(() => driver.run(), "m3-durable-not-alone", /read-pending, commit/);
});

test("M3: a step that emits two durable effects is refused", () => {
  const { driver } = setup({
    server: onStart([
      write("store-content", { command: {} }),
      { kind: "put-chunk", lane: "transfer:1", command: {} },
    ]),
  });
  assertViolation(() => driver.run(), "m3-durable-not-alone");
});

test("M3: the same durable effect emitted alone is accepted", () => {
  const commits: unknown[] = [];
  const { driver } = setup({
    server: onStart([commitEffect([], [])]),
    serverPorts: {
      store: fakeStore({
        commit: (transaction: never) => {
          commits.push(transaction);
          return "precondition-failed";
        },
      }),
    },
  });
  assert.equal(driver.run().stopped, "idle");
  assert.equal(commits.length, 1);
});

// Rule M3: one effect in flight per lane.

test("M3: a lane that emits again before its result returns is refused", () => {
  const { driver } = setup({
    options: { effectLatency: SLOW },
    server: (input) =>
      input.kind === "start" || input.kind === "timer"
        ? [write("read-pending", { vault: VAULT })]
        : [],
    serverPorts: { store: fakeStore({ readPending: () => [] }) },
  });
  driver.injectServer({ kind: "timer", purpose: "retention" }, 1);
  assertViolation(() => driver.run(), "m3-lane-busy", /lane write emitted read-pending/);
});

test("M3: a durable effect may not start while a read is in flight in its lane", () => {
  const { driver } = setup({
    options: { effectLatency: SLOW },
    server: (input) => {
      if (input.kind === "start") return [write("read-pending", { vault: VAULT })];
      return input.kind === "timer" ? [commitEffect([], [])] : [];
    },
    serverPorts: { store: fakeStore({ readPending: () => [] }) },
  });
  driver.injectServer({ kind: "timer", purpose: "retention" }, 1);
  assertViolation(() => driver.run(), "m3-lane-busy", /emitted commit/);
});

test("M3: two effects for one lane in the same step are refused", () => {
  const { driver } = setup({
    server: onStart([write("read-pending", { vault: VAULT }), write("read-page", { query: {} })]),
  });
  assertViolation(() => driver.run(), "m3-lane-busy");
});

test("M3: the device is one lane, so its next effect waits for the last result", () => {
  const { driver } = setup({
    options: { effectLatency: SLOW },
    device: (input) =>
      input.kind === "start" || input.kind === "timer" ? [{ kind: "vault-list" }] : [],
  });
  driver.injectDevice(DEVICE, { kind: "timer", purpose: "retry" }, 1);
  assertViolation(() => driver.run(), "m3-lane-busy", /lane device/);
});

test("M3: a lane may continue once its result has returned", () => {
  let reads = 0;
  const { driver, server } = setup({
    server: (input) => {
      if (input.kind !== "start" && input.kind !== "effect-result") return [];
      return reads++ < 5 ? [write("read-pending", { vault: VAULT })] : [];
    },
    serverPorts: { store: fakeStore({ readPending: () => [] }) },
  });
  assert.equal(driver.run().stopped, "idle");
  assert.equal(kindsOf(server.inputs).filter((kind) => kind === "effect-result").length, 5);
});

test("M3: separate lanes may overlap, including a durable effect in a transfer lane", () => {
  const { driver, server } = setup({
    options: { effectLatency: SLOW },
    server: (input) => {
      if (input.kind === "start") return [write("read-pending", { vault: VAULT })];
      return input.kind === "timer" ? [{ kind: "put-chunk", lane: "transfer:1", command: {} }] : [];
    },
    serverPorts: { store: fakeStore({ readPending: () => [], putChunk: () => ({}) }) },
  });
  driver.injectServer({ kind: "timer", purpose: "retention" }, 1);
  assert.equal(driver.run().stopped, "idle");
  assert.equal(kindsOf(server.inputs).filter((kind) => kind === "effect-result").length, 2);
});

// Rule K11: results arrive as scheduled events.

test("K11: a result is never delivered inside the step that asked for it", () => {
  const { driver, server } = setup({
    server: onStart([write("read-pending", { vault: VAULT })]),
    serverPorts: { store: fakeStore({ readPending: () => [] }) },
  });
  driver.runUntil(() => server.inputs.length > 0);
  assert.deepEqual(kindsOf(server.inputs), ["start"]);
  assert.equal(driver.now, 0);
  driver.run();
  assert.deepEqual(kindsOf(server.inputs), ["start", "effect-result"]);
  assert.ok(driver.now >= 1, "the result must arrive later in virtual time");
});

test("K11: every delay and instant is drawn, and the read happens inside the delay", () => {
  const emitted: number[] = [];
  const performed: number[] = [];
  const delivered: number[] = [];
  let driverNow = (): number => 0;
  const { driver } = setup({
    options: { effectLatency: { minMs: 5, maxMs: 30 } },
    server: (input) => {
      if (input.kind === "effect-result") delivered.push(driverNow());
      if ((input.kind !== "start" && input.kind !== "effect-result") || emitted.length >= 60) {
        return [];
      }
      emitted.push(driverNow());
      return [write("read-pending", { vault: VAULT })];
    },
    serverPorts: {
      store: fakeStore({
        readPending: () => {
          performed.push(driverNow());
          return [];
        },
      }),
    },
  });
  driverNow = () => driver.now;
  driver.run();

  assert.equal(delivered.length, 60);
  const delays = new Set<number>();
  let strictlyInside = 0;
  emitted.forEach((at, index) => {
    const read = performed[index] as number;
    const result = delivered[index] as number;
    delays.add(result - at);
    assert.ok(result - at >= 5 && result - at <= 30, `delay ${result - at} is outside the range`);
    assert.ok(read >= at && read <= result, "the read must happen within the delay");
    if (read > at && read < result) strictlyInside++;
  });
  assert.ok(delays.size > 5, "delays must vary");
  assert.ok(strictlyInside > 0, "reads must land at drawn instants inside the delay");
  assert.ok(driver.streams.stream("effect-latency").draws >= 120);
});

test("K11: any input due before the result is delivered first", () => {
  const { driver, server } = setup({
    options: { effectLatency: FIXED },
    server: onStart([write("read-pending", { vault: VAULT })]),
    serverPorts: { store: fakeStore({ readPending: () => [] }) },
  });
  driver.injectServer({ kind: "timer", purpose: "retention" }, 9);
  driver.injectServer({ kind: "timer", purpose: "device-state" }, 11);
  driver.run();
  assert.deepEqual(kindsOf(server.inputs), ["start", "timer", "effect-result", "timer"]);
});

test("K11: a result is what was true at its instant, even if the double changes it later", () => {
  const shared: string[] = [];
  let calls = 0;
  const { driver, server } = setup({
    server: (input) =>
      input.kind === "start" || (input.kind === "effect-result" && calls < 2)
        ? [write("read-pending", { vault: VAULT })]
        : [],
    serverPorts: {
      store: fakeStore({
        readPending: () => {
          calls++;
          if (calls === 2) shared.push("written after the first read");
          return shared;
        },
      }),
    },
  });
  driver.run();
  const first = server.inputs.find((input) => input.kind === "effect-result");
  assert.deepEqual(first?.kind === "effect-result" ? first.result.value : null, []);
  assert.equal(shared.length, 1);
});

test("K11: a latency that leaves no interval is refused", () => {
  assert.throws(() => setup({ options: { effectLatency: { minMs: 0, maxMs: 5 } } }), RangeError);
});

// Rule K12: a commit must name every file it changes.

test("K12: a commit that changes a file with no expect entry is refused", () => {
  const commits: unknown[] = [];
  const { driver } = setup({
    server: onStart([commitEffect([FILE], [])]),
    serverPorts: {
      store: fakeStore({
        commit: (transaction: never) => {
          commits.push(transaction);
          return "precondition-failed";
        },
      }),
    },
  });
  assertViolation(() => driver.run(), "k12-missing-expect", /no expect entry for file-1/);
  assert.deepEqual(commits, [], "the commit must never reach the store");
});

for (const [name, change] of [
  ["a revision", { revisions: [{ fileId: FILE }] }],
  ["a folder-move member", { entry: { members: [{ fileId: FILE }] } }],
  ["a plain-file change", { pendingPlain: [{ fileId: FILE }] }],
] as const) {
  test(`K12: a file changed through ${name} needs an expect entry too`, () => {
    const { driver } = setup({
      server: onStart([
        write("commit", {
          transaction: { vault: VAULT, expect: { head: toSeq(0n), files: [] }, ...change },
        }),
      ]),
    });
    assertViolation(() => driver.run(), "k12-missing-expect", /file-1/);
  });
}

test("K12: a commit with no expect at all is refused", () => {
  const { driver } = setup({
    server: onStart([write("commit", { transaction: { vault: VAULT } })]),
  });
  assertViolation(() => driver.run(), "k12-missing-expect", /no expect/);
});

test("K12: a commit whose expect names no head is refused", () => {
  const { driver } = setup({
    server: onStart([write("commit", { transaction: { vault: VAULT, expect: { files: [] } } })]),
  });
  assertViolation(() => driver.run(), "k12-missing-expect", /no head/);
});

test("K12: a commit that names every changed file is performed", () => {
  const commits: unknown[] = [];
  const { driver } = setup({
    server: onStart([commitEffect([FILE], [FILE])]),
    serverPorts: {
      store: fakeStore({
        commit: (transaction: never) => {
          commits.push(transaction);
          return "precondition-failed";
        },
      }),
    },
  });
  driver.run();
  assert.equal(commits.length, 1);
});

// Rule K2: nothing is awaited.

test("K2: a double that returns a promise fails the run", () => {
  const { driver } = setup({
    server: onStart([write("read-pending", { vault: VAULT })]),
    serverPorts: { store: fakeStore({ readPending: () => Promise.resolve([]) }) },
  });
  assertViolation(() => driver.run(), "k2-async-double", /store\.readPending/);
});

test("K2: a double that returns a rejected promise fails the run and leaves nothing unhandled", () => {
  const { driver } = setup({
    server: onStart([write("read-pending", { vault: VAULT })]),
    serverPorts: {
      store: fakeStore({ readPending: () => Promise.reject(new Error("too late")) }),
    },
  });
  assertViolation(() => driver.run(), "k2-async-double");
});

test("K2: a double that returns any thenable fails the run", () => {
  const { driver } = setup({
    server: onStart([write("read-pending", { vault: VAULT })]),
    // biome-ignore lint/suspicious/noThenProperty: this double is deliberately a thenable.
    serverPorts: { store: fakeStore({ readPending: () => ({ then: () => {} }) }) },
  });
  assertViolation(() => driver.run(), "k2-async-double");
});

test("K2: a device double that returns a promise fails the run", () => {
  const { driver } = setup({
    device: (input) => (input.kind === "start" ? [{ kind: "read-capabilities" }] : []),
    devicePorts: {
      capabilities: {
        selectiveSyncRules: () => Promise.resolve({ excludedFolders: [] }),
      },
    },
  });
  assertViolation(() => driver.run(), "k2-async-double", /selectiveSyncRules/);
});

test("K2: a promise hidden inside a result fails the run", () => {
  const { driver } = setup({
    server: onStart([write("read-pending", { vault: VAULT })]),
    serverPorts: { store: fakeStore({ readPending: () => [Promise.resolve(1)] }) },
  });
  assertViolation(() => driver.run(), "k2-async-double", /result of read-pending\[0\]/);
});

test("K2: a sink that returns a promise fails the run", () => {
  const { driver } = setup({
    server: onStart([write("alert", { alert: { kind: "wrong-volume" } })]),
    serverPorts: { alerts: { alert: (() => Promise.resolve()) as never } },
  });
  assertViolation(() => driver.run(), "k2-async-double", /alerts\.alert/);
});

test("K2: a machine whose step returns a promise fails the run", () => {
  const server = {
    start: () => ({}),
    step: () => Promise.resolve({ state: {}, effects: [] }),
  };
  const driver = new EffectDriver({
    seed: 1,
    server: { config: CONFIG, machine: server as never, ports: serverPorts() },
    devices: [],
  });
  driver.start();
  assertViolation(() => driver.run(), "k2-async-machine");
});

// Rules M2 and M7: effects are data, and a step never throws.

test("M2: an effect that holds a function is refused", () => {
  const { driver } = setup({
    server: onStart([write("read-pending", { vault: VAULT, callback: () => {} })]),
  });
  assertViolation(() => driver.run(), "m2-malformed-effect", /callback/);
});

test("M2: an effect that holds a class instance is refused", () => {
  const { driver } = setup({
    server: onStart([write("read-pending", { vault: new Map() })]),
  });
  assertViolation(() => driver.run(), "m2-malformed-effect", /class/);
});

test("M2: an effect that refers to itself is refused", () => {
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  const { driver } = setup({ server: onStart([write("read-pending", { vault: loop })]) });
  assertViolation(() => driver.run(), "m2-malformed-effect", /refers to itself/);
});

test("M2: an unknown effect kind is refused", () => {
  const { driver } = setup({ server: onStart([write("format-disk")]) });
  assertViolation(() => driver.run(), "m2-malformed-effect", /format-disk/);
});

test("M2: a device may not emit a server effect", () => {
  const { driver } = setup({
    device: (input) => (input.kind === "start" ? [{ kind: "commit" }] : []),
  });
  assertViolation(() => driver.run(), "m2-malformed-effect", /unknown effect kind commit/);
});

test("M2: a server effect with no lane is refused", () => {
  const { driver } = setup({
    server: onStart([{ kind: "read-pending", vault: VAULT }]),
  });
  assertViolation(() => driver.run(), "m2-malformed-effect", /no valid lane/);
});

test("M2: an effect id may not be used twice", () => {
  const server = {
    start: () => ({}),
    step: (state: object, input: ServerInput) => ({
      state,
      effects:
        input.kind === "start" || input.kind === "effect-result"
          ? [{ id: 1, kind: "read-pending", lane: "write", vault: VAULT }]
          : [],
    }),
  };
  const driver = new EffectDriver({
    seed: 1,
    server: {
      config: CONFIG,
      machine: server as never,
      ports: serverPorts({ store: fakeStore({ readPending: () => [] }) }),
    },
    devices: [],
  });
  driver.start();
  assertViolation(() => driver.run(), "m2-malformed-effect", /already used/);
});

test("M2: a double whose result is not plain data fails the run", () => {
  const { driver } = setup({
    server: onStart([write("read-pending", { vault: VAULT })]),
    serverPorts: { store: fakeStore({ readPending: () => new Map() }) },
  });
  assertViolation(() => driver.run(), "m2-malformed-result", /class/);
});

test("M7: a step that throws fails the run and names the input", () => {
  const { driver } = setup({
    server: () => {
      throw new Error("unhandled state");
    },
  });
  assertViolation(() => driver.run(), "m7-step-threw", /start threw: unhandled state/);
});

// Rule K5: the ambient guard covers every run.

test("K5: a machine that reaches for real randomness fails the run", () => {
  const { driver } = setup({
    server: () => {
      Math.random();
      return [];
    },
  });
  assert.throws(() => driver.run(), AmbientAccessError);
});

// Rule M6: a crash discards the machine and everything in flight.

test("M6: S4-committed keeps the commit, loses its result and discards the machine", () => {
  const commits: unknown[] = [];
  const { driver, server } = setup({
    server: onStart([commitEffect([FILE], [FILE])]),
    serverPorts: {
      store: fakeStore({
        commit: (transaction: never) => {
          commits.push(transaction);
          return "precondition-failed";
        },
      }),
    },
  });
  const armed = driver.armCrash({ node: SERVER_NODE, point: "S4-committed" });
  driver.run();
  assert.equal(armed.fired, true);
  assert.deepEqual(driver.reachedCrashPoints, ["S4-committed"]);
  assert.equal(commits.length, 1, "the commit had taken effect");
  assert.deepEqual(kindsOf(server.inputs), ["start"], "its result must never be delivered");
  assert.equal(driver.isUp(SERVER_NODE), false);
  assert.equal(driver.stateOf(SERVER_NODE), undefined);
});

test("M6: S3-commit-unflushed loses the commit entirely", () => {
  const commits: unknown[] = [];
  const { driver, server } = setup({
    server: onStart([commitEffect([FILE], [FILE])]),
    serverPorts: {
      store: fakeStore({
        commit: (transaction: never) => {
          commits.push(transaction);
          return "precondition-failed";
        },
      }),
    },
  });
  driver.armCrash({ node: SERVER_NODE, point: "S3-commit-unflushed" });
  driver.run();
  assert.deepEqual(commits, []);
  assert.deepEqual(kindsOf(server.inputs), ["start"]);
  assert.equal(driver.pendingEvents, 0, "nothing of the crashed machine may stay scheduled");
});

test("M6: a restart calls start again and sends a start input to a fresh state", () => {
  const { driver, server } = setup({
    server: onStart([commitEffect([FILE], [FILE])]),
    serverPorts: { store: fakeStore({ commit: () => "precondition-failed" }) },
  });
  driver.armCrash({ node: SERVER_NODE, point: "S4-committed" });
  driver.run();
  assert.equal(server.starts(), 1);

  driver.restart(SERVER_NODE);
  assert.equal(server.starts(), 2, "the machine must be built again from nothing");
  driver.run();
  assert.deepEqual(kindsOf(server.inputs), ["start", "start", "effect-result"]);
  assert.equal(driver.incarnationOf(SERVER_NODE), 2);
  assert.equal((driver.stateOf(SERVER_NODE) as ScriptedState).seen, 2);
});

test("M6: a crash discards in-flight results, timers, waiting inputs and arriving messages", () => {
  const { driver, server } = setup({
    options: {
      effectLatency: SLOW,
      networkLatency: { minMs: 50, maxMs: 50 },
      captureTrace: true,
    },
    server: onStart([
      write("read-pending", { vault: VAULT }),
      { kind: "read-page", lane: "transfer:1", query: {} },
      { kind: "schedule-timer", lane: "transfer:2", purpose: "retention", delayMs: 1 },
    ]),
    device: (input) => (input.kind === "start" ? [{ kind: "send", request: pullRequest(1n) }] : []),
    serverPorts: {
      store: fakeStore({ readPending: () => [], readPage: () => ({}) }),
    },
  });
  driver.injectServer({ kind: "timer", purpose: "device-state" }, 2);
  driver.armCrash({
    node: SERVER_NODE,
    point: "S8-between-ops",
    at: { phase: "input-received", kind: "timer" },
  });
  driver.run();

  assert.deepEqual(kindsOf(server.inputs), ["start"], "nothing may reach the crashed machine");
  assert.equal(driver.network.inFlight, 0);
  assert.equal(driver.pendingEvents, 0);
  const crash = driver.trace.events.findIndex((event) => event.kind === "crash");
  const delivered = driver.trace.events
    .slice(crash)
    .filter((event) => event.kind === "effect-delivered" || event.kind === "net-deliver")
    .filter((event) =>
      event.fields.some(
        ([key, value]) => (key === "node" || key === "to") && value === SERVER_NODE,
      ),
    );
  assert.deepEqual(delivered, [], "nothing may reach the server after the crash");
  assert.ok(
    driver.trace.events.some((event) => event.kind === "net-lost"),
    "the device's request must be lost with the server",
  );
});

test("M6: a request in flight to a crashed server fails the device's connection", () => {
  const { driver, device } = setup({
    options: { networkLatency: { minMs: 50, maxMs: 50 }, failureDetectMs: 500 },
    device: (input) => (input.kind === "start" ? [{ kind: "send", request: pullRequest(1n) }] : []),
  });
  driver.runUntil(() => device.inputs.length > 0);
  driver.crash(SERVER_NODE);
  driver.run();
  assert.ok(kindsOf(device.inputs).includes("connection-lost"));
});

test("M6: a crash inside a double's write is reached as a named point", () => {
  const store = new InMemoryDeviceStore();
  store.crashInsideNextWrite(0);
  const reopened: unknown[] = [];
  const bytes = Uint8Array.of(1, 2, 3);
  const device = scriptedMachine<DeviceInput>((input) =>
    input.kind === "start"
      ? [{ kind: "stage-content", hash: sha256ContentHash(bytes), bytes }]
      : [],
  );
  const driver = new EffectDriver({
    seed: 3,
    server: {
      config: CONFIG,
      machine: scriptedMachine<ServerInput>(idleServer).machine,
      ports: serverPorts(),
    },
    devices: [
      {
        id: DEVICE,
        config: CONFIG,
        machine: device.machine,
        ports: devicePorts({ store }),
        reopen: (ports) => {
          reopened.push(ports.store);
          return { ...ports, store: (ports.store as InMemoryDeviceStore).crash() };
        },
      },
    ],
  });
  driver.start();
  driver.armCrash({
    node: DEVICE,
    point: "D1-staged",
    at: { phase: "effect-inside", kind: "stage-content" },
  });
  driver.run();
  assert.deepEqual(driver.reachedCrashPoints, ["D1-staged"]);
  assert.equal(driver.isUp(DEVICE), false);
  assert.deepEqual(reopened, [store], "the doubles must be reopened after the crash");
  assert.deepEqual(kindsOf(device.inputs), ["start"]);
});

test("a named crash point with no known boundary must state one", () => {
  const { driver } = setup();
  assert.throws(
    () => driver.armCrash({ node: SERVER_NODE, point: "S8-between-ops" }),
    DriverUsageError,
  );
  assert.throws(
    () =>
      driver.armCrash({
        node: SERVER_NODE,
        point: "S8-between-ops",
        at: { phase: "effect-performed", kind: "no-such-effect" },
      }),
    DriverUsageError,
  );
  assert.throws(() => driver.armCrash({ node: "nobody", point: "S4-committed" }), DriverUsageError);
});

test("a crash that was armed and never reached is reported", () => {
  const { driver } = setup();
  const armed = driver.armCrash({ node: SERVER_NODE, point: "S4-committed" });
  driver.run();
  assert.deepEqual(driver.unfiredCrashes(), [armed]);
});

test("a crash fires at the stated occurrence of its boundary", () => {
  let reads = 0;
  const { driver, server } = setup({
    server: (input) => {
      if (input.kind !== "start" && input.kind !== "effect-result") return [];
      return reads++ < 5 ? [write("read-pending", { vault: VAULT })] : [];
    },
    serverPorts: { store: fakeStore({ readPending: () => [] }) },
  });
  driver.armCrash({
    node: SERVER_NODE,
    point: "S8-between-ops",
    at: { phase: "result-delivered", kind: "read-pending", occurrence: 3 },
  });
  driver.run();
  assert.equal(kindsOf(server.inputs).filter((kind) => kind === "effect-result").length, 3);
  assert.equal(driver.isUp(SERVER_NODE), false);
});

test("a crashed node cannot crash again, and a running node cannot restart", () => {
  const { driver } = setup();
  driver.run();
  assert.throws(() => driver.restart(SERVER_NODE), DriverUsageError);
  driver.crash(SERVER_NODE);
  assert.throws(() => driver.crash(SERVER_NODE), DriverUsageError);
});

// The real machines, the real codec and real doubles, end to end.

interface RealRun {
  readonly driver: EffectDriver;
  readonly device: ReturnType<typeof scriptedMachine<DeviceInput>>;
  readonly store: { current: InMemoryServerStore };
}

/** The real server, held by a journal problem, answering one device that retries when cut off. */
function realServer(seed = 5, options: Partial<EffectDriverOptions> = {}): RealRun {
  const evidence = new ScriptedRestoreEvidence();
  evidence.reportProblem("journal-unusable");
  const auth = new AcceptAllAuth(EPOCH);
  const token = auth.tokenFor(DEVICE, VAULT);
  const store = { current: new InMemoryServerStore() };
  let counter = 0n;
  const device = scriptedMachine<DeviceInput>((input) => {
    if (input.kind !== "start" && input.kind !== "connection-lost") return [];
    counter++;
    return [{ kind: "send", request: pullRequest(counter) }];
  });
  const ports = devicePorts();
  (ports.identity as unknown as { pair(token: string): void }).pair(token);
  const driver = new EffectDriver({
    seed,
    server: {
      config: CONFIG,
      ports: serverPorts({ evidence, auth, store: store.current }),
      reopen: (current) => {
        store.current = store.current.crash();
        return { ...current, store: store.current };
      },
    },
    devices: [{ id: DEVICE, config: CONFIG, machine: device.machine, ports }],
    failureDetectMs: 1000,
    ...options,
  });
  return { driver, device, store };
}

function responsesOf(inputs: readonly DeviceInput[]): readonly Response[] {
  return inputs.flatMap((input) => (input.kind === "response" ? [input.response] : []));
}

test("a request crosses the real codec to the real server machine and its answer comes back", () => {
  const { driver, device } = realServer();
  driver.start();
  driver.run();
  const [response] = responsesOf(device.inputs);
  assert.equal(response?.kind, "rejection");
  assert.equal(response?.kind === "rejection" ? response.code : null, "sync-unavailable");
  assert.equal(response?.requestCounter, 1n, "the real server read the counter from the bytes");
});

test("the real device machine boots through the driver from real doubles", () => {
  const begins: string[] = [];
  const driver = new EffectDriver({
    seed: 2,
    server: { config: CONFIG, ports: serverPorts() },
    devices: [{ id: DEVICE, config: CONFIG, ports: devicePorts() }],
    observer: {
      requestSent: (_device, request) => {
        if (request.kind === "cold-start-begin") begins.push(request.coldStartId);
      },
    },
  });
  driver.start();
  // This server never answers the begin. The run used to go idle there; under FR-145 the device's
  // reply timer expires and it sends begin again, backing off, so the run never goes idle.
  assert.equal(driver.run({ maxSteps: 200 }).stopped, "max-steps");
  const state = driver.stateOf(DEVICE) as { phase: { kind: string } };
  assert.equal(state.phase.kind, "cold-start");
  assert.ok(begins.length > 1, "begin is sent again after the reply timer");
  assert.equal(new Set(begins).size, 1, "always with the same cold-start ID");
});

test("S1-received: the real server crashes on a request, restarts and answers the retry", () => {
  const { driver, device } = realServer();
  driver.start();
  driver.armCrash({ node: SERVER_NODE, point: "S1-received" });
  driver.runUntil(() => !driver.isUp(SERVER_NODE));
  assert.deepEqual(driver.reachedCrashPoints, ["S1-received"]);
  driver.restart(SERVER_NODE);
  driver.run();
  assert.ok(kindsOf(device.inputs).includes("connection-lost"));
  const responses = responsesOf(device.inputs);
  assert.equal(responses.length, 1);
  assert.equal(responses[0]?.requestCounter, 2n, "only the retry is answered");
});

test("S7-sent: the real server's answer is lost with the crash, and the device retries", () => {
  const { driver, device } = realServer();
  driver.start();
  driver.armCrash({ node: SERVER_NODE, point: "S7-sent" });
  driver.runUntil(() => !driver.isUp(SERVER_NODE));
  assert.deepEqual(responsesOf(device.inputs), []);
  driver.restart(SERVER_NODE);
  driver.run();
  assert.equal(responsesOf(device.inputs)[0]?.requestCounter, 2n);
});

test("S7-sent: when the schedule says so, an answer already sent still arrives", () => {
  const { driver, device } = realServer();
  driver.start();
  driver.armCrash({ node: SERVER_NODE, point: "S7-sent", outbound: "deliver" });
  driver.run();
  assert.equal(driver.isUp(SERVER_NODE), false);
  assert.equal(responsesOf(device.inputs)[0]?.requestCounter, 1n);
});

test("a dropped request reaches the device as a lost connection, and the retry succeeds", () => {
  const { driver, device } = realServer();
  const fault = driver.network.script({ channel: "request", nth: 1 }, { kind: "drop" });
  driver.start();
  driver.run();
  assert.equal(fault.firedOn, 1);
  assert.deepEqual(kindsOf(device.inputs).slice(0, 3), [
    "start",
    "effect-result",
    "connection-lost",
  ]);
  assert.equal(responsesOf(device.inputs)[0]?.requestCounter, 2n);
});

test("a duplicated request is answered twice, because the server really saw it twice", () => {
  const { driver, device } = realServer();
  driver.network.script({ channel: "request" }, { kind: "duplicate" });
  driver.start();
  driver.run();
  assert.equal(responsesOf(device.inputs).length, 2);
});

// Hints and transfers through the driver.

test("a hint reaches the device as a decoded hint unless its channel is down", () => {
  const liveHint = {
    kind: "send",
    lane: "write",
    message: { to: "live-update", connection: liveConnectionId(DEVICE), hint: hint(9n) },
  };
  const { driver, device } = setup({ server: onStart([liveHint]) });
  driver.run();
  const received = device.inputs.find((input) => input.kind === "hint");
  assert.equal(received?.kind === "hint" ? received.hint.head : null, 9n);

  const dropped = setup({ server: onStart([liveHint]) });
  dropped.driver.network.setHintChannel(DEVICE, "down");
  dropped.driver.run();
  assert.equal(
    dropped.device.inputs.some((input) => input.kind === "hint"),
    false,
  );
});

const UPLOAD_STATUS = {
  kind: "upload-status",
  version: 1,
  vault: VAULT,
  epoch: null,
  lineage: null,
  coldStartId: null,
  hash: sha256ContentHash(new Uint8Array(0)),
  size: 0,
  chunkSize: 1024,
};

test("a transfer's result is the decoded response, delivered as an effect result", () => {
  const { driver, device, server } = setup({
    device: (input) =>
      input.kind === "start" ? [{ kind: "transfer", request: UPLOAD_STATUS }] : [],
    server: (input) => {
      if (input.kind !== "request") return [];
      return [
        write("send", {
          message: { to: "connection", connection: input.connection, response: rejection(1n) },
        }),
      ];
    },
  });
  driver.run();
  assert.deepEqual(kindsOf(server.inputs), ["start", "request", "effect-result"]);
  const result = device.inputs.find((input) => input.kind === "effect-result");
  const value = result?.kind === "effect-result" ? result.result.value : null;
  assert.equal((value as Response | null)?.kind, "rejection");
  assert.equal((value as Response | null)?.requestCounter, 1n);
});

test("a transfer whose request is lost returns null as its result", () => {
  const { driver, device } = setup({
    options: { failureDetectMs: 200 },
    device: (input) =>
      input.kind === "start" ? [{ kind: "transfer", request: UPLOAD_STATUS }] : [],
  });
  driver.network.script({ channel: "transfer-request" }, { kind: "drop" });
  driver.run();
  const result = device.inputs.find((input) => input.kind === "effect-result");
  assert.equal(result?.kind === "effect-result" ? result.result.value : "none", null);
});

/** A device that starts one transfer, a server that answers it, and what the observer is shown. */
function observedTransfer(options: Partial<EffectDriverOptions> = {}) {
  const shown: { device: string; request: string; response: string; inputsBefore: number }[] = [];
  const holder: { device?: { inputs: readonly DeviceInput[] } } = {};
  const made = setup({
    options: {
      ...options,
      observer: {
        transferDelivered: (device, request, response) => {
          shown.push({
            device,
            request: request.kind,
            response: response.kind,
            inputsBefore: holder.device?.inputs.length ?? -1,
          });
        },
      },
    },
    device: (input) =>
      input.kind === "start" ? [{ kind: "transfer", request: UPLOAD_STATUS }] : [],
    server: (input) => {
      if (input.kind !== "request") return [];
      return [
        write("send", {
          message: { to: "connection", connection: input.connection, response: rejection(1n) },
        }),
      ];
    },
  });
  holder.device = made.device;
  return { ...made, shown };
}

test("a transfer's response is shown to the observer as it is handed to the device, before the machine sees it", () => {
  const { driver, device, shown } = observedTransfer();
  driver.run();
  assert.deepEqual(shown, [
    { device: DEVICE, request: "upload-status", response: "rejection", inputsBefore: 1 },
  ]);
  assert.deepEqual(kindsOf(device.inputs), ["start", "effect-result"]);
});

test("a transfer whose request is lost shows the observer no response", () => {
  const { driver, device, shown } = observedTransfer({ failureDetectMs: 200 });
  driver.network.script({ channel: "transfer-request" }, { kind: "drop" });
  driver.run();
  assert.deepEqual(kindsOf(device.inputs), ["start", "effect-result"]);
  assert.deepEqual(shown, []);
});

test("a transfer whose response is lost shows the observer no response", () => {
  const { driver, shown } = observedTransfer({ failureDetectMs: 200 });
  driver.network.script({ channel: "transfer-response" }, { kind: "drop" });
  driver.run();
  assert.deepEqual(shown, []);
});

test("a transfer answered after its device crashed shows the observer no response", () => {
  const { driver, server, device, shown } = observedTransfer();
  while (!server.inputs.some((input) => input.kind === "request")) driver.run({ maxSteps: 1 });
  driver.crash(DEVICE);
  driver.run();
  assert.deepEqual(kindsOf(device.inputs), ["start"]);
  assert.deepEqual(shown, []);
});

test("a timer asked for again replaces the one still running", () => {
  const timerRequests: (readonly EffectBody[])[] = [
    [write("schedule-timer", { purpose: "retention", delayMs: 1000 })],
    [write("schedule-timer", { purpose: "retention", delayMs: 5000 })],
  ];
  const { driver, server } = setup({
    options: { effectLatency: { minMs: 1, maxMs: 1 } },
    server: (input) =>
      input.kind === "start" || input.kind === "effect-result" ? (timerRequests.shift() ?? []) : [],
  });
  driver.run();
  assert.equal(kindsOf(server.inputs).filter((kind) => kind === "timer").length, 1);
});

/** A device's `reply` timer inputs, with the virtual time each arrived. */
function replyTimers(
  inputs: readonly { readonly input: DeviceInput; readonly at: number }[],
): { readonly effect: number | undefined; readonly at: number }[] {
  return inputs.flatMap(({ input, at }) =>
    input.kind === "timer" && input.purpose === "reply" ? [{ effect: input.effect, at }] : [],
  );
}

test("FR-145: a send carrying a reply timeout starts the reply timer as it leaves, naming the effect", () => {
  const seen: { input: DeviceInput; at: number }[] = [];
  let sentAt = -1;
  const holder: { driver?: EffectDriver } = {};
  const { driver } = setup({
    options: {
      effectLatency: { minMs: 1, maxMs: 1 },
      observer: { requestSent: () => (sentAt = holder.driver?.now ?? -1) },
    },
    device: (input) => {
      seen.push({ input, at: holder.driver?.now ?? -1 });
      return input.kind === "start"
        ? [{ kind: "send", request: pullRequest(1n), replyTimeoutMs: 30_000 }]
        : [];
    },
  });
  holder.driver = driver;
  driver.run();
  assert.deepEqual(replyTimers(seen), [{ effect: 1, at: sentAt + 30_000 }]);
});

test("FR-145: a later send's reply timer replaces the earlier one, and a send without a timeout starts none", () => {
  const seen: { input: DeviceInput; at: number }[] = [];
  const holder: { driver?: EffectDriver } = {};
  let counter = 0n;
  const { driver } = setup({
    options: { effectLatency: { minMs: 1, maxMs: 1 } },
    device: (input) => {
      seen.push({ input, at: holder.driver?.now ?? -1 });
      if (input.kind !== "start" && input.kind !== "effect-result") return [];
      counter++;
      if (counter > 3n) return [];
      // The third send carries no timeout, so it neither starts nor replaces a timer.
      const timeout = counter < 3n ? { replyTimeoutMs: 30_000 } : {};
      return [{ kind: "send", request: pullRequest(counter), ...timeout }];
    },
  });
  holder.driver = driver;
  driver.run();
  const timers = replyTimers(seen);
  assert.equal(timers.length, 1, "the first send's timer was replaced");
  assert.equal(timers[0]?.effect, 2, "the timer names the second send");
});

/**
 * The times a device's periodic-pull and reply timers fired, when it starts both at once and the
 * operating system suspends it for `suspendMs` from 10,000 ms, with `resume` ending the suspension.
 */
function activeTimeRun(
  suspendMs: number,
  resume: "resumed" | "returned-to-app" = "resumed",
): { readonly pull: number[]; readonly reply: number[] } {
  const seen: { input: DeviceInput; at: number }[] = [];
  const holder: { driver?: EffectDriver } = {};
  let sent = 0;
  const { driver } = setup({
    options: { effectLatency: { minMs: 1, maxMs: 1 } },
    device: (input) => {
      seen.push({ input, at: holder.driver?.now ?? -1 });
      if (input.kind === "start") {
        return [{ kind: "schedule-timer", purpose: "periodic-pull", delayMs: 270_000 }];
      }
      sent++;
      return input.kind === "effect-result" && sent === 1
        ? [{ kind: "send", request: pullRequest(1n), replyTimeoutMs: 30_000 }]
        : [];
    },
  });
  holder.driver = driver;
  if (suspendMs > 0) {
    driver.injectDevice(DEVICE, { kind: "app-state", state: "suspended" }, 10_000);
    driver.injectDevice(DEVICE, { kind: "app-state", state: resume }, 10_000 + suspendMs);
  }
  driver.run();
  const fired = (purpose: string) =>
    seen.flatMap(({ input, at }) =>
      input.kind === "timer" && input.purpose === purpose ? [at] : [],
    );
  return { pull: fired("periodic-pull"), reply: fired("reply") };
}

test("SP-328: the periodic-pull timer stops counting while suspended and keeps the time it had left", () => {
  const plain = activeTimeRun(0);
  const suspended = activeTimeRun(3_600_000);
  assert.equal(plain.pull.length, 1);
  assert.deepEqual(suspended.pull, [(plain.pull[0] ?? 0) + 3_600_000]);
  // Returning to the app ends the suspension too.
  assert.deepEqual(activeTimeRun(3_600_000, "returned-to-app").pull, suspended.pull);
});

test("FR-145: the reply timer keeps counting machine time while the device is suspended", () => {
  const plain = activeTimeRun(0);
  const suspended = activeTimeRun(3_600_000);
  assert.equal(plain.reply.length, 1);
  assert.deepEqual(suspended.reply, plain.reply);
  assert.ok((suspended.reply[0] ?? 0) < 10_000 + 3_600_000, "it fired during the suspension");
});

test("an owner's answer is collected for the script, not sent over the network", () => {
  const { driver } = setup({
    server: onStart([
      write("send", {
        message: {
          to: "initiator",
          correlation: "owner-1",
          result: { kind: "refused", reason: "server-held" },
        },
      }),
    ]),
  });
  driver.run();
  assert.deepEqual(driver.initiatorAnswers, [
    { correlation: "owner-1", result: { kind: "refused", reason: "server-held" } },
  ]);
  assert.equal(driver.network.inFlight, 0);
});

// Determinism.

function scenarioDigest(seed: number): {
  digest: string;
  random: string;
  deviceRandomDraws: number;
  latencyDraws: number;
  networkDraws: number;
} {
  const evidence = new ScriptedRestoreEvidence();
  evidence.reportProblem("journal-unusable");
  const auth = new AcceptAllAuth(EPOCH);
  const token = auth.tokenFor(DEVICE, VAULT);
  const drawn: number[] = [];
  let counter = 0n;
  const device = scriptedMachine<DeviceInput>((input, env) => {
    drawn.push(...env.random(4));
    if (input.kind !== "start" && input.kind !== "connection-lost") return [];
    counter++;
    return [{ kind: "send", request: pullRequest(counter) }];
  });
  const ports = devicePorts();
  (ports.identity as unknown as { pair(token: string): void }).pair(token);
  const store = { current: new InMemoryServerStore() };
  const driver = new EffectDriver({
    seed,
    server: {
      config: CONFIG,
      ports: serverPorts({ evidence, auth, store: store.current }),
      reopen: (current) => {
        store.current = store.current.crash();
        return { ...current, store: store.current };
      },
    },
    devices: [{ id: DEVICE, config: CONFIG, machine: device.machine, ports }],
    effectLatency: { minMs: 1, maxMs: 90 },
    networkLatency: { minMs: 1, maxMs: 90 },
    failureDetectMs: 700,
  });
  driver.network.script({ channel: "request", nth: 2 }, { kind: "delay", byMs: 33 });
  driver.network.script({ channel: "response", nth: 1 }, { kind: "duplicate" });
  driver.start();
  driver.armCrash({ node: SERVER_NODE, point: "S7-sent" });
  driver.runUntil(() => !driver.isUp(SERVER_NODE));
  driver.restart(SERVER_NODE);
  driver.run();
  return {
    digest: driver.trace.digest,
    random: drawn.join(","),
    deviceRandomDraws: driver.streams.stream(`env.random:device:${DEVICE}`).draws,
    latencyDraws: driver.streams.stream("effect-latency").draws,
    networkDraws: driver.streams.stream("network").draws,
  };
}

test("the same seed gives the identical trace digest", () => {
  const first = scenarioDigest(42);
  const second = scenarioDigest(42);
  assert.equal(first.digest, second.digest);
  assert.equal(first.random, second.random);
  assert.match(first.digest, /^[0-9a-f]{64}$/);
});

test("another seed gives another trace", () => {
  assert.notEqual(scenarioDigest(42).digest, scenarioDigest(43).digest);
});

test("every random choice of a run was drawn from a named stream", () => {
  const { deviceRandomDraws, latencyDraws, networkDraws } = scenarioDigest(42);
  assert.ok(latencyDraws > 0, "effect latency must come from its stream");
  assert.ok(networkDraws > 0, "network latency must come from its stream");
  assert.ok(deviceRandomDraws > 0, "env.random must come from the node's stream");
});
