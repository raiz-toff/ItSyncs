/**
 * The device machine's contract: its effect and input tables, rules M1 to M8, and the phases of
 * data-model section 5.2. Behaviour of each action has its own test file.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type Counter,
  type DeviceEnv,
  type DeviceStoreSnapshot,
  DURABLE_EFFECT_KINDS,
  defaultVersionRegistry,
  type MachineConfig,
  type RejectionCode,
  TABLE_R,
} from "@obsidockd/protocol";
import { RevisionSuffixCopyPath, ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import {
  DEVICE_EFFECT_DURABILITY,
  DEVICE_EFFECT_KINDS,
  type DeviceEffect,
  isDurableDeviceEffect,
  type PlannedDeviceEffect,
} from "#src/effects.js";
import {
  type DeviceInput,
  type DeviceInputKind,
  type DeviceState,
  deviceMachine,
  planEffects,
  settle,
} from "#src/machine.js";
import { E1, page, Rig, rejection, syncState } from "./harness.js";

const CONTRACT = fileURLToPath(
  new URL("../../../../specs/001-sync-protocol/contracts/machine-interface.md", import.meta.url),
);
const SOURCE_ROOT = fileURLToPath(new URL("../src", import.meta.url));

const CONFIG: MachineConfig = {
  paths: new ScriptedPathPolicy(),
  conflictCopyPaths: new RevisionSuffixCopyPath(),
  versions: defaultVersionRegistry(),
};

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || ArrayBuffer.isView(value)) return value;
  for (const inner of Object.values(value)) deepFreeze(inner);
  return Object.freeze(value);
}

/** The state without the injected pure policies, which are plain data everywhere else. */
function data(state: DeviceState): Omit<DeviceState, "settings"> {
  const { settings: _settings, ...rest } = state;
  return rest;
}

function emptySnapshot(): DeviceStoreSnapshot {
  return {
    state: syncState(),
    bindings: [],
    queue: [],
    staged: [],
    blocked: [],
    held: [],
    missing: [],
    exclusions: [],
    intents: [],
  };
}

/** A running device with a pull outstanding, so a matched response can be tested. */
function runningRig(): Rig {
  const rig = new Rig();
  rig.seed();
  rig.boot();
  assert.equal(rig.state.phase.kind, "running");
  assert.equal(rig.lastSent().kind, "pull");
  return rig;
}

function rejected(code: RejectionCode, reason?: string): Rig {
  const rig = runningRig();
  rig.input({ kind: "response", response: rejection(rig.counter(), code, reason) });
  return rig;
}

const waitingRig = (): Rig => {
  const rig = rejected("device-suspended");
  assert.equal(rig.state.phase.kind, "waiting");
  return rig;
};

const stoppedRig = (): Rig => {
  const rig = rejected("not-authorized");
  assert.equal(rig.state.phase.kind, "stopped");
  return rig;
};

const coldStartRig = (): Rig => {
  const rig = new Rig();
  rig.boot();
  assert.equal(rig.state.phase.kind, "cold-start");
  return rig;
};

/** One input of each kind, so a new input kind fails compilation here until it is covered. */
const ONE_OF_EACH: Readonly<Record<DeviceInputKind, DeviceInput>> = {
  start: { kind: "start" },
  "effect-result": { kind: "effect-result", id: 4242, result: { effect: "send", value: null } },
  response: { kind: "response", response: rejection(99n as Counter, "cursor-expired") },
  "connection-lost": { kind: "connection-lost" },
  capabilities: {
    kind: "capabilities",
    capabilities: {
      version: 1,
      epoch: E1,
      currentVersion: 1,
      previousVersion: null,
      chunkSize: 65_536,
      singleHost: true,
    },
  },
  hint: { kind: "hint", hint: { kind: "hint", vault: "v", epoch: E1, head: 1n as never } },
  "vault-event": {
    kind: "vault-event",
    event: { kind: "delete", path: "a.md" as never, modifiedMs: 1 },
  },
  "scan-result": { kind: "scan-result", files: [] },
  "app-state": { kind: "app-state", state: "returned-to-app" },
  "selective-sync-changed": { kind: "selective-sync-changed" },
  "user-choice": {
    kind: "user-choice",
    choice: { item: "held", path: "a.md" as never, choice: "remove-local-copy" },
  },
  timer: { kind: "timer", purpose: "periodic-pull" },
};

// The effect and input tables.

function contractSection(from: string, to: string): string {
  const text = readFileSync(CONTRACT, "utf8");
  return text.slice(text.indexOf(from), text.indexOf(to));
}

test("the effect table names exactly the contract's effects and durability", () => {
  const rows = contractSection("### 5.2 Effects", "### 5.3").split("\n");
  const named = new Map<string, boolean>();
  for (const row of rows) {
    const cells = row.split("|");
    const durable = cells[2]?.trim();
    if (durable !== "No" && durable !== "**Yes**") continue;
    for (const match of (cells[1] ?? "").matchAll(/`([a-z-]+)`/g)) {
      named.set(match[1] as string, durable === "**Yes**");
    }
  }
  assert.deepEqual(new Set(DEVICE_EFFECT_KINDS), new Set(named.keys()));
  for (const kind of DEVICE_EFFECT_KINDS) {
    assert.equal(DEVICE_EFFECT_DURABILITY[kind], named.get(kind), kind);
    assert.equal(
      isDurableDeviceEffect(kind),
      (DURABLE_EFFECT_KINDS as readonly string[]).includes(kind),
      kind,
    );
  }
});

test("the input table names exactly the contract's inputs", () => {
  const rows = contractSection("### 5.1 Inputs", "### 5.2").split("\n");
  const named = rows.flatMap((row) => {
    const match = /^\| `([a-z-]+)` \|/.exec(row);
    return match === null ? [] : [match[1] as string];
  });
  assert.deepEqual(new Set(Object.keys(ONE_OF_EACH)), new Set(named));
});

// M1 and M2.

test("M1: the same state and input give the same step", () => {
  const rig = runningRig();
  const frozen = deepFreeze(rig.state);
  for (const input of Object.values(ONE_OF_EACH)) {
    assert.deepEqual(
      deviceMachine.step(frozen, input, rig.env),
      deviceMachine.step(frozen, input, rig.env),
    );
  }
});

test("M1: the device env has no clock, and no input before start draws randomness", () => {
  const strict: DeviceEnv = { random: () => assert.fail("no randomness is drawn") };
  assert.equal("nowMs" in strict, false);
  let state = deviceMachine.start(CONFIG);
  for (const input of Object.values(ONE_OF_EACH)) {
    if (input.kind === "start") continue;
    state = deviceMachine.step(state, input, strict).state;
  }
});

test("M1: a file's modification time changes nothing", () => {
  const event = (modifiedMs: number): DeviceInput => ({
    kind: "vault-event",
    event: { kind: "modify", path: "a.md" as never, modifiedMs },
  });
  const rig = runningRig();
  rig.input({ kind: "response", response: page(rig.counter(), []) });
  assert.deepEqual(
    deviceMachine.step(rig.state, event(1), rig.env),
    deviceMachine.step(rig.state, event(9_000_000), rig.env),
  );
});

// M3, by the shape of `settle`.

const COMMIT: PlannedDeviceEffect = { kind: "device-commit", transaction: {} };
const STATUS: PlannedDeviceEffect = {
  kind: "notify-user",
  code: "code",
  detail: { path: null, file: null, reason: null },
};

const release = (state: DeviceState): DeviceState => ({ ...state, inFlight: null });

test("M3: a durable effect leaves alone and the next effect waits for its result", () => {
  const first = settle(planEffects(deviceMachine.start(CONFIG), [COMMIT, STATUS]));
  assert.deepEqual(
    first.effects.map((e) => e.kind),
    ["device-commit"],
  );
  assert.deepEqual(settle(first.state).effects, [], "nothing leaves while the commit is in flight");
  assert.deepEqual(
    settle(release(first.state)).effects.map((e) => e.kind),
    ["notify-user"],
  );
});

test("M3: effects leave one at a time, in the planned order, and none is lost", () => {
  const plan: PlannedDeviceEffect[] = [COMMIT, STATUS, COMMIT, COMMIT, STATUS];
  let state = planEffects(deviceMachine.start(CONFIG), plan);
  const kinds: string[] = [];
  for (let turn = 0; turn < plan.length; turn++) {
    const out = settle(state);
    assert.equal(out.effects.length, 1);
    kinds.push((out.effects[0] as DeviceEffect).kind);
    state = release(out.state);
  }
  assert.deepEqual(
    kinds,
    plan.map((e) => e.kind),
  );
  assert.deepEqual(settle(state).effects, []);
});

test("M3: every step of a full sync emits at most one effect, a durable one alone", () => {
  // The rig asserts M2 and M3 on every step it takes.
  const rig = runningRig();
  rig.input({ kind: "response", response: page(rig.counter(), []) });
  rig.vault.userSave("notes/x.md" as never, new TextEncoder().encode("x"));
  rig.deliverEvents();
  assert.ok(rig.emitted.some((e) => e.kind === "stage-content"));
});

test("M3: an input arriving during a read waits behind the effect in flight", () => {
  const rig = new Rig();
  rig.seed();
  const [load] = rig.step({ kind: "start" });
  assert.equal(load?.kind, "load-durable");
  assert.deepEqual(
    rig.step({
      kind: "hint",
      hint: ONE_OF_EACH.hint.kind === "hint" ? ONE_OF_EACH.hint.hint : (null as never),
    }),
    [],
  );
  assert.deepEqual(
    rig.step({
      kind: "vault-event",
      event: { kind: "modify", path: "n.md" as never, modifiedMs: 0 },
    }),
    [],
  );
  assert.equal(rig.state.events.length, 1, "an event during booting waits in the list (FR-136)");
});

// M4, M5 and M6.

test("M4: durable state arrives only through an effect result, and state is plain data", () => {
  const rig = new Rig();
  rig.seed();
  const [load] = rig.step({ kind: "start" });
  assert.equal(load?.kind, "load-durable");
  assert.equal(rig.state.store, null);
  rig.run();
  assert.deepEqual(
    structuredClone(data(rig.state)),
    data(rig.state),
    "state holds no function or port",
  );
});

test("M5: the mirror equals the store after every commit, and is rebuilt only by loading", () => {
  const rig = runningRig();
  rig.input({ kind: "response", response: page(rig.counter(), []) });
  rig.vault.userSave("notes/x.md" as never, new TextEncoder().encode("x"));
  rig.deliverEvents();
  const loaded = rig.snapshot();
  const mirror = rig.state.store as DeviceStoreSnapshot;
  assert.deepEqual(mirror.queue, loaded.queue);
  assert.deepEqual(mirror.bindings, loaded.bindings);
  assert.deepEqual(mirror.state, loaded.state);
});

test("M6: a crash discards machine state and a restart loads durable state again", () => {
  const rig = runningRig();
  rig.step(ONE_OF_EACH.hint);
  const fresh = deviceMachine.start(rig.config);
  assert.deepEqual(data(fresh), data(deviceMachine.start(rig.config)));
  assert.equal(fresh.phase.kind, "created");
  assert.equal(fresh.store, null);
  assert.equal(fresh.work.pullDue, false);
  rig.crash();
  const [load] = rig.step({ kind: "start" });
  assert.equal(load?.kind, "load-durable");
});

test("M6: a stopped device boots normally after a restart", () => {
  const rig = stoppedRig();
  rig.crash();
  rig.boot();
  assert.equal(rig.state.phase.kind, "running");
});

test("M6: a second start input never boots twice", () => {
  const rig = new Rig();
  rig.seed();
  rig.step({ kind: "start" });
  assert.deepEqual(rig.step({ kind: "start" }), []);
  assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "already-started" });
});

// M7.

const PHASES: readonly (readonly [string, () => Rig])[] = [
  ["created", () => new Rig()],
  [
    "booting",
    () => {
      const rig = new Rig();
      rig.seed();
      rig.step({ kind: "start" });
      return rig;
    },
  ],
  ["running", runningRig],
  ["waiting", waitingRig],
  ["cold-start", coldStartRig],
  ["stopped", stoppedRig],
];

const JUNK: readonly unknown[] = [
  null,
  undefined,
  3,
  "start",
  {},
  { kind: "no-such-input" },
  { kind: "effect-result" },
  { kind: "effect-result", id: "x", result: null },
  { kind: "response" },
  { kind: "response", response: null },
  { kind: "response", response: { kind: "rejection" } },
  { kind: "app-state" },
  { kind: "app-state", state: "no-such-state" },
  { kind: "timer" },
  { kind: "timer", purpose: "no-such-purpose" },
  { kind: "vault-event" },
  { kind: "vault-event", event: { kind: "rename", path: "a.md" } },
  { kind: "user-choice" },
];

for (const [name, make] of PHASES) {
  test(`M7: every input is handled in phase ${name}`, () => {
    for (const input of Object.values(ONE_OF_EACH)) {
      const rig = make();
      rig.open = null;
      const effects = deviceMachine.step(rig.state, input, rig.env).effects;
      assert.ok(effects.length <= 1, input.kind);
    }
  });

  test(`M7: malformed inputs never throw in phase ${name}`, () => {
    for (const input of JUNK) {
      const rig = make();
      const before = rig.state.phase;
      const out = deviceMachine.step(deepFreeze(rig.state), input as DeviceInput, rig.env);
      assert.deepEqual(out.state.phase, before);
      assert.deepEqual(out.effects, []);
    }
  });
}

test("M7: a result of the wrong kind stops the lane instead of moving it on", () => {
  const rig = new Rig();
  const [load] = rig.step({ kind: "start" });
  const id = (load as DeviceEffect).id;
  const out = deviceMachine.step(
    deepFreeze(rig.state),
    { kind: "effect-result", id, result: { effect: "send", value: null } },
    rig.env,
  );
  assert.deepEqual(out.effects, []);
  assert.deepEqual(out.state.lastNote, { note: "ignored", reason: "result-kind-mismatch" });
  assert.equal(out.state.inFlight?.id, id);
});

test("M7: a malformed load result stops the boot, and never counts as lost state", () => {
  const noCounter = { ...emptySnapshot(), state: { ...syncState(), counter: 0 } };
  for (const value of [null, 7, {}, { state: {} }, { state: {}, queue: [null] }, noCounter]) {
    const rig = new Rig();
    const [load] = rig.step({ kind: "start" });
    const out = deviceMachine.step(
      deepFreeze(rig.state),
      {
        kind: "effect-result",
        id: (load as DeviceEffect).id,
        result: { effect: "load-durable", value: value as never },
      },
      rig.env,
    );
    assert.deepEqual(out.effects, []);
    assert.equal(out.state.phase.kind, "booting");
    assert.deepEqual(out.state.lastNote, { note: "ignored", reason: "malformed-input" });
  }
});

test("M7: a result nothing is waiting for is ignored", () => {
  const rig = runningRig();
  assert.deepEqual(rig.step(ONE_OF_EACH["effect-result"]), []);
  assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "unknown-effect" });
});

// M8.

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === "testing" ? [] : sourceFiles(full);
    return name.endsWith(".js") ? [full] : [];
  });
}

test("M8: production code has no test flag or fault switch", () => {
  const files = sourceFiles(SOURCE_ROOT);
  assert.ok(files.length > 10);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /NODE_ENV|testMode|isTest\b|faultSwitch|injectFault|__TEST__/, file);
  }
});

// Phases (data-model section 5.2).

test("booting reads durable state, then the rules, and only then runs", () => {
  const rig = new Rig();
  rig.seed();
  const [load] = rig.step({ kind: "start" });
  assert.equal(rig.state.phase.kind, "booting");
  rig.open = null;
  const [read] = rig.step({
    kind: "effect-result",
    id: (load as DeviceEffect).id,
    result: { effect: "load-durable", value: emptySnapshot() },
  });
  assert.equal(read?.kind, "read-capabilities");
  assert.equal(rig.state.phase.kind, "booting");
  rig.run();
  assert.equal(rig.state.phase.kind, "running");
  assert.deepEqual(rig.state.capabilities.rules, { excludedFolders: [] });
});

test("FR-063, FR-065: booting goes to cold-start for lost state, no state, or an unfinished reconcile", () => {
  const unfinished = {
    coldStartId: "K1" as never,
    beganUnder: null,
    signedEpoch: null,
    lineage: null,
    snapshot: null,
    seen: null,
    manifestPage: null,
    decidedOffers: [],
    frozenOffers: [],
  };
  const cases: readonly (readonly [DeviceStoreSnapshot | { kind: "lost" }, string])[] = [
    [{ kind: "lost" }, "lost-state"],
    [{ ...emptySnapshot(), state: syncState({ epoch: null }) }, "no-state"],
    [{ ...emptySnapshot(), state: syncState({ coldStart: unfinished }) }, "resume"],
  ];
  for (const [value, cause] of cases) {
    const rig = new Rig();
    const [load] = rig.step({ kind: "start" });
    rig.open = null;
    rig.step({
      kind: "effect-result",
      id: (load as DeviceEffect).id,
      result: { effect: "load-durable", value },
    });
    rig.run();
    const { phase } = rig.state;
    assert.ok(phase.kind === "cold-start");
    assert.equal(phase.cause, cause);
    // The reconcile starts with begin, and nothing else is sent first (FR-120).
    assert.deepEqual(
      rig.sent.map((request) => request.kind),
      ["cold-start-begin"],
      cause,
    );
  }
});

test("rules that change during a read are read again before the boot finishes", () => {
  const rig = new Rig();
  rig.seed();
  rig.boot((e) => e.kind === "read-capabilities");
  rig.step({ kind: "selective-sync-changed" });
  rig.capabilities.setRules({ excludedFolders: ["x" as never] });
  rig.run();
  assert.equal(rig.emitted.filter((e) => e.kind === "read-capabilities").length, 2);
  assert.equal(rig.state.phase.kind, "running");
  assert.deepEqual(rig.state.capabilities.rules, { excludedFolders: ["x"] });
});

test("SP-039 support: a rules change while running reads the rules and creates no delete or move", () => {
  const rig = runningRig();
  rig.input({ kind: "response", response: page(rig.counter(), []) });
  const before = rig.emitted.length;
  rig.capabilities.setRules({ excludedFolders: ["notes" as never] });
  rig.input({ kind: "selective-sync-changed" });
  const kinds = rig.emitted.slice(before).map((e) => e.kind);
  assert.deepEqual(kinds, ["read-capabilities"]);
  assert.deepEqual(rig.queue(), []);
});

test("FR-016: every rejection in Table R leads to the phase its reaction names", () => {
  const expected = {
    "stop-update": "stopped",
    "stop-pair-again": "stopped",
    "stop-report": "stopped",
    "wait-retry": "waiting",
    "cold-start": "cold-start",
    "cold-start-after-hold": "cold-start",
    "cold-start-no-lineage": "cold-start",
    "ignore-continue": "running",
  } as const;
  for (const row of TABLE_R) {
    const rig = rejected(row.code, row.reason ?? undefined);
    assert.equal(rig.state.phase.kind, expected[row.reaction], row.code);
  }
});

test("FR-014: a response for another request is ignored", () => {
  for (const counter of [3n, 99n, null]) {
    const rig = runningRig();
    rig.input({
      kind: "response",
      response: rejection(counter as Counter | null, "not-authorized"),
    });
    assert.equal(rig.state.phase.kind, "running");
    assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "unmatched-response" });
  }
});

test("an identity conflict with an unknown reason changes nothing", () => {
  const rig = rejected("identity-conflict", "made-up");
  assert.equal(rig.state.phase.kind, "running");
});

test("waiting returns to running on a timer, a return to the app or regained network", () => {
  const inputs: readonly DeviceInput[] = [
    { kind: "timer", purpose: "retry" },
    { kind: "timer", purpose: "periodic-pull" },
    { kind: "app-state", state: "returned-to-app" },
    { kind: "app-state", state: "network-regained" },
    { kind: "app-state", state: "resumed" },
  ];
  for (const input of inputs) {
    const rig = waitingRig();
    rig.input(input);
    assert.equal(rig.state.phase.kind, "running", input.kind);
  }
});

test("waiting stays waiting on a hint, a lost connection or going to the background", () => {
  const inputs: readonly DeviceInput[] = [
    ONE_OF_EACH.hint,
    { kind: "connection-lost" },
    { kind: "app-state", state: "background" },
    { kind: "app-state", state: "suspended" },
  ];
  for (const input of inputs) {
    const rig = waitingRig();
    rig.input(input);
    assert.equal(rig.state.phase.kind, "waiting", input.kind);
  }
});

test("stopped ends only with a restart: no input leaves it, and files and queue are kept", () => {
  for (const input of Object.values(ONE_OF_EACH)) {
    const rig = stoppedRig();
    const work = rig.state.work;
    const queue = rig.queue();
    rig.step(input);
    assert.equal(rig.state.phase.kind, "stopped", input.kind);
    assert.deepEqual(rig.state.work, work, `${input.kind} recorded work while stopped`);
    assert.deepEqual(rig.queue(), queue);
  }
});

test("FR-067, FR-120: no input makes a device in a cold-start reconcile push or pull", () => {
  for (const input of Object.values(ONE_OF_EACH)) {
    const rig = coldStartRig();
    rig.input(input);
    assert.equal(rig.state.phase.kind, "cold-start", input.kind);
    for (const request of rig.sent) {
      assert.ok(request.kind !== "push" && request.kind !== "pull", input.kind);
    }
  }
});

test("FR-134: a held-item choice naming no held item is refused and removes nothing", () => {
  const rig = runningRig();
  assert.deepEqual(rig.step(ONE_OF_EACH["user-choice"]), []);
  assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "choice-not-offered" });
});
