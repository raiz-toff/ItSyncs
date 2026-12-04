import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  breaksDurableEffectRule,
  DURABLE_EFFECT_KINDS,
  defaultVersionRegistry,
  type EpochId,
  type MachineConfig,
  type Rejection,
  type RevisionId,
  type ServerEnv,
  toServerTimeMs,
} from "@obsidockd/protocol";
import {
  FixedSecretCrypto,
  RevisionSuffixCopyPath,
  ScriptedPathPolicy,
} from "@obsidockd/protocol/testing";
import {
  isDurableServerEffect,
  NOT_IMPLEMENTED,
  type PlannedServerEffect,
  SERVER_EFFECT_DURABILITY,
  SERVER_EFFECT_KINDS,
  type ServerEffect,
  type ServerEffectResult,
} from "#src/effects.js";
import {
  HELD_OWNER_ACTIONS,
  OWNER_ACTION_KINDS,
  type OwnerActionKind,
  planEffects,
  type ServerInput,
  type ServerInputKind,
  type ServerMachineConfig,
  type ServerState,
  serverMachine,
  settle,
} from "#src/machine.js";
import type { BootFacts, StartupReport, SyncHoldReason } from "#src/ports/index.js";
import { readRequest } from "#src/request-pipeline.js";

const CONTRACT = fileURLToPath(
  new URL("../../../../specs/001-sync-protocol/contracts/machine-interface.md", import.meta.url),
);
const SOURCES = ["effects.js", "machine.js"].map((name) =>
  fileURLToPath(new URL(`../src/${name}`, import.meta.url)),
);

const CONFIG: ServerMachineConfig = {
  paths: new ScriptedPathPolicy(),
  conflictCopyPaths: new RevisionSuffixCopyPath(),
  versions: defaultVersionRegistry(),
  cryptoPort: new FixedSecretCrypto(),
};
/** The shared config alone, with no crypto port: the server must never serve with it. */
const SHARED_ONLY: MachineConfig = {
  paths: CONFIG.paths,
  conflictCopyPaths: CONFIG.conflictCopyPaths,
  versions: CONFIG.versions,
};

/** The state without its policies, which are functions and are compared by identity. */
function data(state: ServerState): Omit<ServerState, "config"> & { config: null } {
  return { ...state, config: null };
}
const EPOCH = "11111111-1111-4111-8111-111111111111" as EpochId;
const NEWER_EPOCH = "22222222-2222-4222-8222-222222222222" as EpochId;

const env: ServerEnv = {
  random: (bytes) => new Uint8Array(bytes),
  nowMs: () => toServerTimeMs(5000),
};

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || ArrayBuffer.isView(value)) return value;
  for (const inner of Object.values(value)) deepFreeze(inner);
  return Object.freeze(value);
}

/**
 * Drives the machine and checks rules M1 to M3 on every step: the state and input are frozen, the
 * step is synchronous, each effect is plain data, and no lane sends while it has one in flight.
 */
class Run {
  state: ServerState;
  readonly emitted: ServerEffect[] = [];
  readonly open = new Map<number, ServerEffect>();

  constructor(state: ServerState = serverMachine.start(CONFIG)) {
    this.state = state;
  }

  step(input: ServerInput): ServerEffect[] {
    const before = structuredClone(data(this.state));
    const out = serverMachine.step(deepFreeze(this.state), deepFreeze(input), env);
    assert.deepEqual(data(this.state), before, "step changed the state it was given");
    assert.equal(out.state.config, this.state.config, "the policies are carried, never copied");
    assert.equal(
      breaksDurableEffectRule(out.effects),
      false,
      "M3: a durable effect left with others",
    );
    for (const effect of out.effects) {
      assert.equal(typeof effect.id, "number");
      assert.deepEqual(structuredClone(effect), effect, "M2: an effect is plain data");
      for (const open of this.open.values()) {
        assert.notEqual(open.lane, effect.lane, `M3: ${effect.kind} left a busy lane`);
      }
      assert.equal(this.open.has(effect.id), false);
      this.open.set(effect.id, effect);
      this.emitted.push(effect);
    }
    this.state = out.state;
    return [...out.effects];
  }

  reply(effect: ServerEffect, result: ServerEffectResult): ServerEffect[] {
    this.open.delete(effect.id);
    return this.step({ kind: "effect-result", id: effect.id, result });
  }

  /** Acknowledges a `send`, which is the last effect of a lane input. */
  ack(effect: ServerEffect): ServerEffect[] {
    assert.equal(effect.kind, "send");
    return this.reply(effect, { effect: "send", value: null });
  }
}

function only(effects: readonly ServerEffect[]): ServerEffect {
  assert.equal(effects.length, 1, `expected one effect, got ${effects.map((e) => e.kind)}`);
  return effects[0] as ServerEffect;
}

function boot(
  options: {
    hold?: SyncHoldReason;
    secretStatus?: BootFacts["secretStatus"];
    acceptPending?: boolean;
  } = {},
): ServerEffectResult {
  const value = {
    meta: {
      currentEpoch: EPOCH,
      secretGeneration: 1,
      secretReplaced: false,
      syncHold:
        options.hold === undefined
          ? null
          : { reason: options.hold, startedAt: toServerTimeMs(1), evidenceEpochs: [] },
      evidenceAcceptPending: options.acceptPending ?? false,
      devicesSuspendedSince: null,
    },
    epochs: [],
    vaults: [],
    secretStatus: options.secretStatus ?? "current",
  } as unknown as BootFacts;
  return { effect: "load-boot", value };
}

const report = (value: StartupReport): ServerEffectResult => ({ effect: "startup-check", value });

const VALID: ServerEffectResult = {
  effect: "authenticate",
  value: { kind: "valid", device: "device-a", issuedUnderEpoch: EPOCH },
};

/** Facts for a vault that has not opened and a device with no record. */
function factsResult(epoch: EpochId = EPOCH): ServerEffectResult {
  return {
    effect: "read-request-facts",
    value: {
      facts: {
        meta: {
          currentEpoch: epoch,
          secretGeneration: 1,
          secretReplaced: false,
          syncHold: null,
          evidenceAcceptPending: false,
          devicesSuspendedSince: null,
        },
        vault: null,
        device: null,
        epochRecords: [],
        lineageRecords: [],
        positionRecords: [],
        coldStart: null,
        plainFilesPending: false,
      },
      floor: 0n,
    },
  } as unknown as ServerEffectResult;
}

const RECEIPT: ServerEffectResult = {
  effect: "commit",
  value: { head: 0n, headCheck: "A".repeat(43) },
} as unknown as ServerEffectResult;

const pull = (counter: number): ServerInput => ({
  kind: "request",
  connection: `c${counter}`,
  token: "token",
  body: {
    version: 1,
    kind: "pull",
    vault: "vault-1",
    nonce: { lineage: null, counter: String(counter) },
  },
});

const chunk = (connection = "transfer-1"): ServerInput => ({
  kind: "request",
  connection,
  token: "token",
  body: { version: 1, kind: "upload-chunk", vault: "vault-1", index: 0 },
});

const owner = (action: OwnerActionKind, correlation = "owner-1"): ServerInput => ({
  kind: "owner-action",
  correlation,
  action: { action, vault: "vault-1", target: null },
});

const webEdit = (base: string | null, correlation = "web-1"): ServerInput => ({
  kind: "server-origin-change",
  correlation,
  change: {
    origin: "web",
    action: "edit",
    vault: "vault-1",
    path: "a.md" as never,
    base: base as RevisionId | null,
  },
});

const diskChange: ServerInput = {
  kind: "server-origin-change",
  correlation: "disk-1",
  change: { origin: "disk-watcher", vault: "vault-1", path: "a.md" as never },
};

/** One input of each kind, so a new input kind fails compilation here until it is covered. */
const ONE_OF_EACH: Readonly<Record<ServerInputKind, ServerInput>> = {
  start: { kind: "start" },
  request: pull(9),
  "effect-result": { kind: "effect-result", id: 4242, result: { effect: "send", value: null } },
  "owner-action": owner("accept-hold"),
  "server-origin-change": webEdit("revision-1"),
  timer: { kind: "timer", purpose: "retention" },
};

function started(): { run: Run; load: ServerEffect } {
  const run = new Run();
  return { run, load: only(run.step({ kind: "start" })) };
}

/** Held by a durable hold. A wrong volume is still reported, since adopting it would end the hold. */
function heldRun(reason: SyncHoldReason = "wrong-volume"): Run {
  const { run, load } = started();
  const check = only(run.reply(load, boot({ hold: reason })));
  assert.equal(check.kind, "startup-check");
  const checked =
    reason === "wrong-volume" ? report({ kind: "hold", reason }) : report({ kind: "ok" });
  assert.deepEqual(run.reply(check, checked), []);
  assert.equal(run.state.phase.kind, "held");
  return run;
}

/** With no crypto port, startup stops before serving (fail closed). */
function blockedRun(): Run {
  const run = new Run(serverMachine.start(SHARED_ONLY));
  const check = only(run.reply(only(run.step({ kind: "start" })), boot()));
  run.reply(check, report({ kind: "ok" }));
  assert.ok(run.state.phase.kind === "starting" && run.state.phase.blocked !== null);
  return run;
}

/** A startup with no vault to finish or advance goes straight to serving. */
function servingRun(): Run {
  const { run, load } = started();
  const check = only(run.reply(load, boot()));
  assert.deepEqual(run.reply(check, report({ kind: "ok" })), []);
  assert.deepEqual(run.state.phase, { kind: "serving", epoch: EPOCH, vaultIds: [] });
  return run;
}

function sent(effect: ServerEffect): Rejection {
  assert.equal(effect.kind, "send");
  assert.ok(effect.kind === "send" && effect.message.to === "connection");
  return effect.message.response as Rejection;
}

function refusalReason(effect: ServerEffect): string {
  assert.ok(effect.kind === "send" && effect.message.to === "initiator");
  const result = effect.message.result;
  return result.kind === "refused" ? result.reason : result.kind;
}

/**
 * Runs one pull through authentication, facts and Table R, up to its unacknowledged `send`. The
 * pull carries no epoch, so check 5 rejects it, and the rejection is recorded for the device.
 */
function walkPull(run: Run, first: ServerEffect): ServerEffect {
  assert.equal(first.kind, "authenticate");
  const facts = only(run.reply(first, VALID));
  assert.equal(facts.kind, "read-request-facts");
  const recorded = only(run.reply(facts, factsResult()));
  assert.equal(recorded.kind, "commit", "the rejection is recorded for the device");
  return only(run.reply(recorded, RECEIPT));
}

// The effect and input tables.

function contractSection(from: string, to: string): string {
  const text = readFileSync(CONTRACT, "utf8");
  return text.slice(text.indexOf(from), text.indexOf(to));
}

test("the effect table names exactly the contract's effects and durability", () => {
  const rows = contractSection("### 4.2 Effects", "### 4.3").split("\n");
  const named = new Map<string, boolean>();
  for (const row of rows) {
    const cells = row.split("|");
    const durable = cells[2]?.trim();
    if (durable !== "No" && durable !== "**Yes**") continue;
    for (const match of (cells[1] ?? "").matchAll(/`([a-z-]+)`/g)) {
      named.set(match[1] as string, durable === "**Yes**");
    }
  }
  assert.deepEqual(new Set(SERVER_EFFECT_KINDS), new Set(named.keys()));
  for (const kind of SERVER_EFFECT_KINDS) {
    assert.equal(SERVER_EFFECT_DURABILITY[kind], named.get(kind), kind);
    assert.equal(
      isDurableServerEffect(kind),
      (DURABLE_EFFECT_KINDS as readonly string[]).includes(kind),
      kind,
    );
  }
});

test("the input table names exactly the contract's inputs", () => {
  const rows = contractSection("### 4.1 Inputs", "### 4.2").split("\n");
  const named = rows.flatMap((row) => {
    const match = /^\| `([a-z-]+)` \|/.exec(row);
    return match === null ? [] : [match[1] as string];
  });
  assert.deepEqual(new Set(Object.keys(ONE_OF_EACH)), new Set(named));
});

// M1 and M2.

test("M1: the same state, input and env give the same step, and the state is untouched", () => {
  const run = servingRun();
  run.step(pull(1));
  const frozen = deepFreeze(run.state);
  const first = serverMachine.step(frozen, pull(2), env);
  const second = serverMachine.step(frozen, pull(2), env);
  assert.deepEqual(first, second);
  assert.equal(first instanceof Promise, false);
});

test("M1: the clock comes only from env", () => {
  let reads = 0;
  const counting: ServerEnv = {
    random: () => assert.fail("the skeleton draws no randomness"),
    nowMs: () => {
      reads += 1;
      return toServerTimeMs(777);
    },
  };
  const out = serverMachine.step(serverMachine.start(CONFIG), { kind: "start" }, counting);
  assert.equal(out.state.startedAtMs, 777);
  assert.equal(reads, 1);
  const again = serverMachine.step(out.state, { kind: "timer", purpose: "retention" }, counting);
  assert.equal(again.state.startedAtMs, 777);
  assert.equal(reads, 1);
});

test("M2: effects carry increasing IDs, a kind and a lane", () => {
  const run = servingRun();
  const first = only(run.step(pull(1)));
  const beside = only(run.step(chunk()));
  assert.ok(beside.id > first.id);
  assert.equal(first.lane, "write");
  assert.match(beside.lane, /^transfer:\d+$/);
});

// M3, by the shape of `settle`.

const SEND_ALERT: PlannedServerEffect = { kind: "alert", alert: { kind: "wrong-volume" } };
const COMMIT: PlannedServerEffect = {
  kind: "commit",
  transaction: { vault: "vault-1", expect: { head: 0n as never, files: [] } },
};
const RETAIN: PlannedServerEffect = { kind: "run-retention", vault: "vault-1" };

function withTransferLane(state: ServerState): ServerState {
  return {
    ...state,
    transfers: [
      {
        lane: "transfer:1",
        job: {
          request: readRequest("c", null, {}),
          state: { stage: "authenticating" },
        },
        outbox: [],
        inFlight: null,
      },
    ],
  };
}

function clearWrite(state: ServerState): ServerState {
  return { ...state, write: { ...state.write, inFlight: null } };
}

test("M3: a durable effect leaves alone and the next effect waits for its result", () => {
  const planned = planEffects(serverMachine.start(CONFIG), "write", [COMMIT, SEND_ALERT]);
  const first = settle(planned);
  assert.deepEqual(
    first.effects.map((e) => e.kind),
    ["commit"],
  );
  assert.deepEqual(settle(first.state).effects, [], "nothing leaves while the commit is in flight");
  assert.deepEqual(
    settle(clearWrite(first.state)).effects.map((e) => e.kind),
    ["alert"],
  );
});

test("M3: a durable effect waits for an earlier effect of its lane", () => {
  const planned = planEffects(serverMachine.start(CONFIG), "write", [SEND_ALERT, COMMIT]);
  const first = settle(planned);
  assert.deepEqual(
    first.effects.map((e) => e.kind),
    ["alert"],
  );
  assert.deepEqual(settle(first.state).effects, []);
  assert.deepEqual(
    settle(clearWrite(first.state)).effects.map((e) => e.kind),
    ["commit"],
  );
});

test("M3: a durable effect never shares a step with another lane's effect", () => {
  const base = withTransferLane(serverMachine.start(CONFIG));
  const planned = planEffects(planEffects(base, "write", [SEND_ALERT]), "transfer:1", [COMMIT]);
  const first = settle(planned);
  assert.deepEqual(
    first.effects.map((e) => e.kind),
    ["alert"],
    "the durable effect is held back to a later step",
  );
  const second = settle(first.state);
  assert.deepEqual(
    second.effects.map((e) => e.kind),
    ["commit"],
    "it leaves on the next step, while the other lane is still busy",
  );
});

test("M3: every interleaving of planned effects obeys the rule and loses none", () => {
  let seed = 0x2f6e2b1;
  const roll = (limit: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % limit;
  };
  const menu = [SEND_ALERT, COMMIT, RETAIN];
  for (let round = 0; round < 300; round++) {
    let state = withTransferLane(serverMachine.start(CONFIG));
    let total = 0;
    for (const lane of ["write", "transfer:1"] as const) {
      const count = roll(5);
      total += count;
      const plan = Array.from({ length: count }, () => menu[roll(menu.length)]);
      state = planEffects(state, lane, plan as PlannedServerEffect[]);
    }
    const open = new Map<string, ServerEffect>();
    let seen = 0;
    for (let turn = 0; turn < 200 && seen < total; turn++) {
      const out = settle(state);
      state = out.state;
      assert.equal(breaksDurableEffectRule(out.effects), false);
      for (const effect of out.effects) {
        assert.equal(open.has(effect.lane), false, "a lane sent with an effect in flight");
        open.set(effect.lane, effect);
        seen += 1;
      }
      const lanes = [...open.keys()];
      const lane = lanes[roll(Math.max(lanes.length, 1))];
      if (lane === undefined) continue;
      open.delete(lane);
      state =
        lane === "write"
          ? clearWrite(state)
          : {
              ...state,
              transfers: state.transfers.map((t) => ({ ...t, inFlight: null })),
            };
    }
    assert.equal(seen, total, "a planned effect never left");
  }
});

// M4 and M5.

test("M4: the machine reads boot state through an effect and holds no store", () => {
  const { run, load } = started();
  assert.equal(load.kind, "load-boot");
  const rest = data(run.state);
  assert.deepEqual(structuredClone(rest), rest, "beside its policies, state is plain data");
  const policies = Object.keys(run.state.config ?? {}).sort();
  assert.deepEqual(policies, ["conflictCopyPaths", "cryptoPort", "paths", "versions"]);
  for (const policy of Object.values(run.state.config ?? {})) {
    assert.equal(typeof (policy as { commit?: unknown }).commit, "undefined", "no store");
    assert.equal(typeof (policy as { loadBoot?: unknown }).loadBoot, "undefined", "no store");
  }
});

test("M5: only the facts still needed stay in machine state", () => {
  const run = heldRun();
  assert.deepEqual(run.state.phase, { kind: "held", epoch: EPOCH, reason: "wrong-volume" });
  assert.equal(
    JSON.stringify(run.state, (_k, v) => (typeof v === "bigint" ? "" : v)).includes("vaults"),
    false,
  );
});

// M6.

test("M6: a crash discards queued work, and a restart begins again from load-boot", () => {
  const run = servingRun();
  run.step(pull(1));
  run.step(pull(2));
  run.step(owner("accept-hold"));
  run.step(chunk());
  assert.equal(run.state.write.waiting.length, 2);

  const fresh = serverMachine.start(CONFIG);
  assert.deepEqual(fresh, serverMachine.start(CONFIG), "start depends on nothing it was not given");
  assert.equal(fresh.write.waiting.length, 0);
  assert.equal(fresh.transfers.length, 0);
  assert.equal(fresh.phase.kind, "created");

  const restarted = new Run(fresh);
  const first = only(restarted.step({ kind: "start" }));
  assert.equal(first.kind, "load-boot");
  assert.equal(restarted.state.write.waiting.length, 0);
});

test("M6: a result from before the crash finds nothing to continue", () => {
  const fresh = new Run();
  assert.deepEqual(
    fresh.step({ kind: "effect-result", id: 7, result: { effect: "send", value: null } }),
    [],
  );
  assert.deepEqual(fresh.state.lastNote, { note: "ignored", reason: "unknown-effect" });
  assert.equal(fresh.state.phase.kind, "created");
});

test("M6: a second start input never runs a second startup", () => {
  const { run } = started();
  assert.deepEqual(run.step({ kind: "start" }), []);
  assert.deepEqual(run.state.lastNote, { note: "ignored", reason: "already-started" });
});

// M7.

function phases(): readonly (readonly [string, () => Run])[] {
  return [
    ["created", () => new Run()],
    ["starting", () => started().run],
    ["starting, blocked", blockedRun],
    ["held", () => heldRun()],
    ["serving", servingRun],
  ];
}

const JUNK: readonly unknown[] = [
  null,
  undefined,
  7,
  "start",
  {},
  { kind: "no-such-input" },
  { kind: "effect-result" },
  { kind: "effect-result", id: "x", result: null },
  { kind: "request" },
  { kind: "request", connection: 1, token: 2, body: 3 },
  { kind: "request", token: "t", body: { kind: "push", vault: 1, nonce: "x" } },
  { kind: "owner-action" },
  { kind: "owner-action", action: { action: "no-such-action" } },
  { kind: "server-origin-change" },
  { kind: "server-origin-change", change: { origin: "no-such-origin" } },
  { kind: "timer" },
  { kind: "timer", purpose: "no-such-purpose" },
];

for (const [name, make] of phases()) {
  test(`M7: every input is handled in phase ${name}`, () => {
    for (const input of Object.values(ONE_OF_EACH)) {
      const run = make();
      const phase = run.state.phase.kind;
      const effects = run.step(input);
      for (const effect of effects) {
        assert.equal(
          isDurableServerEffect(effect.kind),
          false,
          `${input.kind} sent ${effect.kind}`,
        );
      }
      if (phase !== "serving") assert.notEqual(run.state.phase.kind, "serving");
      if (phase === "starting" || phase === "created") {
        assert.equal(effects.filter((e) => e.kind === "send").length, 0, "answered before ready");
      }
    }
  });

  test(`M7: malformed inputs never throw in phase ${name}`, () => {
    for (const input of JUNK) {
      const run = make();
      const before = run.state.phase;
      const out = serverMachine.step(deepFreeze(run.state), input as ServerInput, env);
      assert.deepEqual(out.state.phase, before);
      for (const effect of out.effects) assert.equal(isDurableServerEffect(effect.kind), false);
    }
  });
}

test("M7: a result of the wrong kind stops the lane instead of moving it on", () => {
  const { run, load } = started();
  const out = serverMachine.step(
    deepFreeze(run.state),
    { kind: "effect-result", id: load.id, result: { effect: "send", value: null } },
    env,
  );
  assert.deepEqual(out.effects, []);
  assert.deepEqual(out.state.lastNote, { note: "ignored", reason: "result-kind-mismatch" });
  assert.deepEqual(out.state.write.inFlight, run.state.write.inFlight);
});

test("M7: a malformed result of the right kind stops the lane", () => {
  const { run, load } = started();
  const out = serverMachine.step(
    deepFreeze(run.state),
    { kind: "effect-result", id: load.id, result: { effect: "load-boot", value: null as never } },
    env,
  );
  assert.deepEqual(out.effects, []);
  assert.equal(out.state.phase.kind, "starting");
  assert.deepEqual(out.state.lastNote, { note: "ignored", reason: "malformed-input" });
});

// M8.

test("M8: production code has no test flag or fault switch", () => {
  for (const file of SOURCES) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /NODE_ENV|testMode|isTest\b|faultSwitch|injectFault|__TEST__/, file);
  }
});

// The write lane (FR-124).

test("FR-124: one lane input runs to its last effect before the next one starts", () => {
  const run = servingRun();
  const first = only(run.step(pull(1)));
  assert.deepEqual(run.step(pull(2)), [], "the second input waits");
  assert.deepEqual(run.step(owner("accept-hold")), [], "so does an owner action");
  assert.equal(run.state.write.waiting.length, 2);

  const answerOne = walkPull(run, first);
  assert.equal(sent(answerOne).requestCounter, 1n);
  assert.equal(run.state.write.waiting.length, 2, "the answer is not the end until it returns");

  const second = only(run.ack(answerOne));
  assert.equal(second.kind, "authenticate");
  assert.equal(run.state.write.waiting.length, 1);
  const answerTwo = walkPull(run, second);
  assert.equal(sent(answerTwo).requestCounter, 2n);

  const third = only(run.ack(answerTwo));
  assert.equal(refusalReason(third), "target-required", "an Accept that names no hold");
  assert.deepEqual(run.ack(third), []);
  assert.equal(run.state.write.job, null);
  assert.equal(run.state.write.waiting.length, 0);
});

test("FR-124: lane inputs finish in the order they arrived", () => {
  const run = servingRun();
  const inputs = [pull(1), owner("restore-file", "second"), webEdit(null, "third"), pull(4)];
  let next = only(run.step(inputs[0] as ServerInput));
  for (const input of inputs.slice(1)) assert.deepEqual(run.step(input), []);

  const answers: string[] = [];
  for (let turn = 0; turn < 20 && next !== undefined; turn++) {
    if (next.kind === "send") {
      const message = next.message;
      answers.push(message.to === "initiator" ? message.correlation : "pull");
      [next] = run.ack(next) as [ServerEffect];
    } else if (next.kind === "authenticate") {
      [next] = run.reply(next, VALID) as [ServerEffect];
    } else if (next.kind === "commit") {
      [next] = run.reply(next, RECEIPT) as [ServerEffect];
    } else {
      [next] = run.reply(next, factsResult()) as [ServerEffect];
    }
  }
  assert.deepEqual(answers, ["pull", "second", "third", "pull"]);
});

test("FR-124: a lane input with several planned effects holds the lane until the last returns", () => {
  const base = servingRun().state;
  const replying: ServerState = { ...base, write: { ...base.write, job: { job: "reply" } } };
  const run = new Run(planEffects(replying, "write", [SEND_ALERT, SEND_ALERT]));
  const queued = run.step(pull(1));
  const first = only(queued);
  assert.equal(first.kind, "alert");

  const second = only(run.reply(first, { effect: "alert", value: null }));
  assert.equal(second.kind, "alert", "the planned effect runs before the job can end");
  assert.deepEqual(run.state.write.job, { job: "reply" });
  assert.equal(run.state.write.waiting.length, 1, "the queued input still waits");

  const next = only(run.reply(second, { effect: "alert", value: null }));
  assert.equal(next.kind, "authenticate", "the queued input starts after the last effect");
  assert.equal(run.state.write.waiting.length, 0);
});

test("FR-124: an input with no effect does not stall the inputs behind it", () => {
  const run = servingRun();
  const first = only(run.step(pull(1)));
  run.step({ kind: "timer", purpose: "retention" });
  run.step({
    kind: "owner-action",
    correlation: "unknown",
    action: { action: "no-such-action", vault: null, target: null },
  } as unknown as ServerInput);
  run.step(pull(2));
  const next = only(run.ack(walkPull(run, first)));
  assert.equal(next.kind, "authenticate");
  assert.equal(run.state.write.waiting.length, 0);
});

test("FR-124: a transfer runs beside a busy lane and finishes on its own", () => {
  const run = servingRun();
  const lane = only(run.step(pull(1)));
  run.step(pull(2));

  const auth = only(run.step(chunk()));
  assert.equal(auth.kind, "authenticate");
  assert.notEqual(auth.lane, "write");
  const facts = only(run.reply(auth, VALID));
  assert.equal(facts.lane, auth.lane);
  assert.equal(facts.kind, "read-request-facts", "a transfer reads facts in its own lane");
  const refusal = only(run.reply(facts, factsResult()));
  assert.equal(refusal.lane, auth.lane);
  assert.equal(sent(refusal).code, "epoch-mismatch", "check 5: the chunk names no epoch");
  assert.deepEqual(run.ack(refusal), []);
  assert.equal(run.state.transfers.length, 0);
  assert.equal(run.state.write.waiting.length, 1, "the transfer did not touch the lane");
  assert.equal(run.state.write.inFlight?.id, lane.id);
});

test("FR-124: two transfers run at once, each in its own lane", () => {
  const run = servingRun();
  const a = only(run.step(chunk("t-a")));
  const b = only(run.step(chunk("t-b")));
  assert.notEqual(a.lane, b.lane);
  assert.equal(run.state.transfers.length, 2);
});

test("FR-124: capabilities requests stay out of the write lane", () => {
  const run = servingRun();
  only(run.step(pull(1)));
  const out = only(
    run.step({ kind: "request", connection: "c", token: null, body: { kind: "capabilities" } }),
  );
  assert.notEqual(out.lane, "write");
});

test("an unreadable request goes through the lane and is refused", () => {
  const run = servingRun();
  const answer = only(
    run.step({ kind: "request", connection: "c", token: null, body: "not a request" }),
  );
  assert.equal(answer.lane, "write");
  assert.equal(sent(answer).code, "version-unsupported", "check 1 is reported first");
  assert.equal(sent(answer).requestCounter, null);
});

// Startup (section 4.3).

test("startup reads boot state, then runs the storage check", () => {
  const { run, load } = started();
  assert.equal(load.kind, "load-boot");
  assert.equal(only(run.reply(load, boot())).kind, "startup-check");
});

test("FR-082: a journal behind the evidence with no vault to carry the new epoch fails closed", () => {
  const outcomes: readonly StartupReport[] = [{ kind: "journal-behind" }];
  for (const outcome of outcomes) {
    const { run, load } = started();
    assert.deepEqual(run.reply(only(run.reply(load, boot())), report(outcome)), []);
    assert.equal(run.state.phase.kind, "starting");
    assert.ok(run.state.phase.kind === "starting" && run.state.phase.blocked !== null);
    assert.equal(run.state.phase.blocked?.marker, NOT_IMPLEMENTED);
    assert.equal(run.state.phase.blocked?.behaviour, "epoch-without-vault");
  }
});

test("a config with no crypto port never starts serving (fail closed)", () => {
  const run = new Run(serverMachine.start(SHARED_ONLY));
  assert.equal(run.state.hasSecret, false);
  const load = only(run.step({ kind: "start" }));
  const check = only(run.reply(load, boot()));
  assert.deepEqual(run.reply(check, report({ kind: "ok" })), [], "no plain-file write, no gap");
  assert.equal(run.state.phase.kind, "starting");
  assert.equal(
    run.state.phase.kind === "starting" ? run.state.phase.blocked?.behaviour : null,
    "secret-missing",
  );
  assert.deepEqual(run.step(pull(1)), [], "nothing is answered");
  const held = new Run(serverMachine.start(SHARED_ONLY));
  const heldCheck = only(held.reply(only(held.step({ kind: "start" })), boot()));
  held.reply(heldCheck, report({ kind: "hold", reason: "wrong-volume" }));
  assert.equal(held.state.phase.kind, "held", "a hold needs no secret to answer");
});

test("FR-116: a replaced secret or a pending accept with no vault to commit through answers nothing", () => {
  for (const options of [{ secretStatus: "replaced" }, { acceptPending: true }] as const) {
    const { run, load } = started();
    const next = run.reply(load, boot(options));
    if (!("acceptPending" in options)) run.reply(only(next), report({ kind: "ok" }));
    else assert.deepEqual(next, [], "startup-check waits for the pending accept");
    assert.equal(run.state.phase.kind, "starting");
    assert.equal(
      run.state.phase.kind === "starting" ? run.state.phase.blocked?.behaviour : null,
      "epoch-without-vault",
    );
    assert.deepEqual(run.step(pull(1)), [], "nothing is answered before the epoch is settled");
    assert.deepEqual(run.step(chunk()), []);
  }
});

test("a blocked startup answers nothing and keeps every input waiting", () => {
  const run = blockedRun();
  assert.deepEqual(run.step(pull(1)), []);
  assert.deepEqual(run.step(owner("confirm-restore")), []);
  assert.deepEqual(run.step(chunk()), []);
  assert.equal(run.state.write.waiting.length, 2);
  assert.equal(run.state.parkedTransfers.length, 1);
});

test("a hold reported by the storage check enters held", () => {
  const { run, load } = started();
  const check = only(run.reply(load, boot()));
  run.reply(check, report({ kind: "hold", reason: "journal-unusable" }));
  assert.deepEqual(run.state.phase, { kind: "held", epoch: EPOCH, reason: "journal-unusable" });
});

test("a durable hold outlives a clean storage check, so it cannot lapse by itself", () => {
  for (const reason of ["journal-unusable", "restore-suspected", "sequence-exhausted"] as const) {
    const run = heldRun(reason);
    assert.deepEqual(run.state.phase, { kind: "held", epoch: EPOCH, reason });
  }
});

test("inputs queued during startup follow the rules of the phase they run in", () => {
  const { run, load } = started();
  const check = only(run.reply(load, boot({ hold: "restore-suspected" })));
  run.step({ kind: "timer", purpose: "retention" });
  run.step(diskChange);
  run.step(owner("accept-hold", "queued-owner"));
  run.step(chunk("parked"));
  assert.equal(run.state.write.waiting.length, 3);

  const released = run.reply(check, report({ kind: "ok" }));
  assert.equal(run.state.phase.kind, "held");
  const answer = released.find((e) => e.lane === "write") as ServerEffect;
  assert.equal(refusalReason(answer), "server-held");
  const transfer = released.find((e) => e.lane !== "write") as ServerEffect;
  assert.equal(transfer.kind, "authenticate", "the parked transfer starts after startup");
  assert.equal(run.state.parkedTransfers.length, 0);
  assert.equal(run.state.write.waiting.length, 0);
});

// Held (section 4.3).

test("held: sync requests are answered sync-unavailable, naming the hold", () => {
  const run = heldRun("restore-suspected");
  const auth = only(run.step(pull(3)));
  assert.equal(auth.kind, "authenticate", "authentication always runs first");
  const answer = sent(only(run.reply(auth, VALID)));
  assert.equal(answer.code, "sync-unavailable");
  assert.equal(answer.reason, "restore-suspected");
  assert.equal(answer.requestCounter, 3n);
  assert.equal(answer.epoch, EPOCH);
});

test("held: transfers are refused too", () => {
  const run = heldRun();
  const auth = only(run.step(chunk()));
  assert.equal(sent(only(run.reply(auth, VALID))).code, "sync-unavailable");
});

test("held: owner actions outside the three allowed are refused and change nothing", () => {
  // Under `wrong-volume`, the three allowed actions start their work, or confirm restore is
  // refused because no suspected restore is in force.
  const allowed: Record<string, string> = {
    "confirm-restore": "not-held",
    "adopt-volume": "adopt-volume",
    "confirm-device-list": "load-boot",
  };
  for (const action of OWNER_ACTION_KINDS) {
    const run = heldRun();
    const before = run.state.phase;
    const reply = only(run.step(owner(action)));
    const expected = HELD_OWNER_ACTIONS.includes(action) ? allowed[action] : "server-held";
    assert.equal(reply.kind === "send" ? refusalReason(reply) : reply.kind, expected, action);
    assert.deepEqual(run.state.phase, before, action);
  }
});

test("held: web and API changes are refused and a disk change is dropped", () => {
  const run = heldRun();
  assert.equal(refusalReason(only(run.step(webEdit("revision-1")))), "server-held");
  const quiet = heldRun();
  assert.deepEqual(quiet.step(diskChange), []);
  assert.deepEqual(quiet.state.lastNote, { note: "ignored", reason: "dropped-while-held" });
});

test("held: a timer runs only device-state evaluation", () => {
  for (const purpose of ["retention", "plain-file-retry"] as const) {
    const run = heldRun();
    assert.deepEqual(run.step({ kind: "timer", purpose }), []);
    assert.deepEqual(run.state.lastNote, { note: "ignored", reason: "not-allowed-while-held" });
  }
  // A held phase names no vaults, so device-state evaluation reads them first.
  const run = heldRun();
  const load = only(run.step({ kind: "timer", purpose: "device-state" }));
  assert.equal(load.kind, "load-boot");
  assert.deepEqual(run.reply(load, boot({ hold: "wrong-volume" })), []);
  assert.equal(run.state.phase.kind, "held");
});

// Serving: Table R decides, and unbuilt behaviour fails closed.

test("serving: a rejected request records only the rejection and contact time (INV-8)", () => {
  const run = servingRun();
  const auth = only(run.step(pull(5)));
  const facts = only(run.reply(auth, VALID));
  const recorded = only(run.reply(facts, factsResult()));
  assert.ok(recorded.kind === "commit");
  const { transaction } = recorded;
  assert.deepEqual(Object.keys(transaction).sort(), ["device", "expect", "vault"]);
  assert.equal(transaction.device?.lastRejection, "epoch-mismatch");
  assert.equal(transaction.device?.lastContactAt, 5000);
  assert.equal(transaction.device?.lastCounter, null, "the nonce is not recorded");
  assert.equal(transaction.device?.lastDeclaredCursor, null, "nor the cursor");
  const answer = only(run.reply(recorded, RECEIPT));
  const rejection = sent(answer);
  assert.equal(rejection.code, "epoch-mismatch");
  assert.equal(rejection.requestCounter, 5n);
  assert.notEqual(rejection.signedEpoch, null, "a device was identified");
  run.ack(answer);
});

test("serving: the rejection carries the epoch the facts just reported", () => {
  const run = servingRun();
  const facts = only(run.reply(only(run.step(pull(1))), VALID));
  const recorded = only(run.reply(facts, factsResult(NEWER_EPOCH)));
  const answer = only(run.reply(recorded, RECEIPT));
  assert.equal(sent(answer).epoch, NEWER_EPOCH);
});

test("serving: an invalid token reads no facts, records nothing and is not-authorized", () => {
  const run = servingRun();
  const auth = only(run.step(pull(1)));
  const answer = only(run.reply(auth, { effect: "authenticate", value: { kind: "invalid" } }));
  assert.equal(sent(answer).code, "not-authorized");
  assert.equal(sent(answer).signedEpoch, null);
  run.ack(answer);
  assert.equal(run.emitted.filter((e) => isDurableServerEffect(e.kind)).length, 0);
});

test("serving: a web edit with no base is refused, and the core never fills one in", () => {
  const run = servingRun();
  assert.equal(refusalReason(only(run.step(webEdit(null)))), "base-required");
});

test("serving: a web edit with no content, and every owner action naming nothing, changes nothing", () => {
  const run = servingRun();
  const edit = only(run.step(webEdit("revision-1")));
  assert.equal(refusalReason(edit), "content-required");
  run.ack(edit);
  const built = new Set([
    "accept-hold",
    "restore-hold",
    "restore-file",
    "use-disk-version",
    "restore-vault",
    "undo-vault-restore",
    "delete-undo-point",
  ]);
  for (const action of OWNER_ACTION_KINDS) {
    const reply = only(run.step(owner(action)));
    const expected =
      action === "decide-later"
        ? "done"
        : action === "confirm-restore" || action === "adopt-volume"
          ? "not-held"
          : action === "use-disk-version-all"
            ? "read-op-facts"
            : built.has(action)
              ? "target-required"
              : NOT_IMPLEMENTED;
    if (expected === "read-op-facts") {
      assert.equal(reply.kind, "read-op-facts", action);
      const answer = only(
        run.reply(reply, {
          effect: "read-op-facts",
          value: {
            facts: {
              head: 0n,
              vault: null,
              operation: null,
              file: null,
              files: [],
              revisions: [],
              liveFiles: [],
              heldHashes: [],
              heldSizes: [],
              holds: [],
              findings: [],
              quotaReached: false,
            },
            floor: 0n,
          },
        } as unknown as ServerEffectResult),
      );
      assert.equal(refusalReason(answer), "done", "no held finding, so nothing is queued");
      run.ack(answer);
      continue;
    }
    if (action === "confirm-device-list") {
      // No token is suspended, so the device list is confirmed with nothing committed.
      assert.equal(reply.kind, "load-boot", action);
      const answer = only(run.reply(reply, boot()));
      assert.equal(refusalReason(answer), "done", action);
      run.ack(answer);
      continue;
    }
    assert.equal(refusalReason(reply), expected, action);
    run.ack(reply);
  }
  assert.equal(run.emitted.filter((e) => isDurableServerEffect(e.kind)).length, 0);
});

test("every unbuilt path reports the one named marker", () => {
  const run = blockedRun();
  assert.deepEqual(run.state.lastNote, {
    note: NOT_IMPLEMENTED,
    detail: { marker: NOT_IMPLEMENTED, behaviour: "secret-missing" },
  });
});

test("serving: a device-state timer over no vault does nothing", () => {
  const run = servingRun();
  assert.deepEqual(run.step({ kind: "timer", purpose: "device-state" }), []);
  assert.equal(run.state.write.job, null);
});
