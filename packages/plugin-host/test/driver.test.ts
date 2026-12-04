/** The driver's rules, over a scripted machine: what it performs, when, and what it drops. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceEffect, DeviceInput } from "@obsidockd/device-core";
import {
  type DeviceStore,
  defaultVersionRegistry,
  type Response,
  type VaultPath,
} from "@obsidockd/protocol";
import { RevisionSuffixCopyPath } from "@obsidockd/protocol/testing";
import {
  DeviceDriver,
  type DeviceMachine,
  type DriverOptions,
  STALL_LOOK_MS,
  STALL_LOOKS,
} from "#src/driver.js";
import type { Exchange } from "#src/net/client.js";
import type { StopReason } from "#src/ports.js";
import { FakeClock, NfcPathPolicy, RecordingLog, seededRandom } from "#src/testing/index.js";
import { MachineTimers } from "#src/timers.js";
import { idle } from "./support.js";

type Reaction = (input: DeviceInput) => readonly Partial<DeviceEffect>[];

interface Rig {
  readonly clock: FakeClock;
  readonly driver: DeviceDriver;
  readonly inputs: DeviceInput[];
  readonly log: RecordingLog;
  readonly stopped: StopReason[];
  readonly exchanges: { resolve(answer: Response | null): void; abandoned: boolean }[];
  starts: number;
}

const STORE: DeviceStore = {
  load: () => ({ kind: "lost" }),
  commit: () => {},
  stage: () => {},
  readStaged: () => null,
};

const PORTS: DriverOptions["ports"] = {
  openStore: () => STORE,
  hasher: { hash: () => "sha256:0" as never },
  capabilities: { selectiveSyncRules: () => ({ excludedFolders: [] }) },
  merge: {
    id: "m",
    mergeability: () => "opaque",
    merge: () => {
      throw new Error("the merge engine failed");
    },
    validate: () => ({ kind: "accepted" }),
  },
  choices: { requestChoice: () => {}, requestBulkChoice: () => {} },
  status: {
    status: () => {
      throw new Error("the display failed");
    },
    notify: () => {},
  },
  identity: { token: () => "t" },
};

/** `react` answers each input with at most one effect, as the machine does. */
function rig(react: Reaction, change: Partial<DriverOptions> = {}): Rig {
  const clock = new FakeClock(idle);
  const inputs: DeviceInput[] = [];
  const log = new RecordingLog();
  const stopped: StopReason[] = [];
  const exchanges: Rig["exchanges"] = [];
  const exchange = (): Exchange<never> => {
    let resolve: (answer: Response | null) => void = () => {};
    const answer = new Promise<Response | null>((done) => {
      resolve = done;
    });
    const open = { resolve, abandoned: false };
    exchanges.push(open);
    return {
      answer: answer as Promise<never>,
      abandon: () => {
        open.abandoned = true;
      },
    };
  };
  const out = { starts: 0 };
  let nextId = 1;
  const machine: DeviceMachine = {
    start: () => {
      out.starts++;
      return {};
    },
    step: (state, input) => {
      inputs.push(input);
      const effects = react(input).map((effect) => ({ id: nextId++, ...effect }) as DeviceEffect);
      return { state, effects };
    },
  };
  const driver = new DeviceDriver({
    config: {
      paths: new NfcPathPolicy(),
      conflictCopyPaths: new RevisionSuffixCopyPath(),
      versions: defaultVersionRegistry(),
    },
    machine,
    ports: PORTS,
    vault: {
      beginStart: () => {},
      recover: async () => {},
      read: () => null,
      hash: () => null,
      list: () => [],
      applyIntent: () => ({ kind: "applied" }),
    },
    network: { send: exchange, transfer: exchange, capabilities: exchange },
    clock,
    random: seededRandom(1),
    log,
    onStopped: (reason) => stopped.push(reason),
    ...change,
  });
  return {
    clock,
    driver,
    inputs,
    log,
    stopped,
    exchanges,
    get starts() {
      return out.starts;
    },
  };
}

const kinds = (inputs: readonly DeviceInput[]): string[] => inputs.map((input) => input.kind);
const SEND = { kind: "send", request: { nonce: {} }, replyTimeoutMs: 30_000 } as never;
const TRANSFER = { kind: "transfer", request: {}, replyTimeoutMs: 30_000 } as never;
const RESPONSE = { kind: "report-result" } as unknown as Response;

const onStart =
  (...effects: Partial<DeviceEffect>[]): Reaction =>
  (input) =>
    input.kind === "start" ? effects : [];

test("inputs fed from inside a step wait their turn", async () => {
  let depth = 0;
  let deepest = 0;
  let fed = false;
  const r = rig(() => {
    depth++;
    deepest = Math.max(deepest, depth);
    if (!fed) {
      fed = true;
      r.driver.feed({ kind: "connection-lost" });
    }
    depth--;
    return [];
  });
  r.driver.start();
  await r.clock.settle();
  assert.equal(deepest, 1);
  assert.deepEqual(kinds(r.inputs), ["start", "connection-lost"]);
});

test("a second effect before the first one's result breaks the rule, and restarts", async () => {
  const vaultRead = { kind: "vault-read", path: "a.md" as VaultPath } as const;
  const r = rig((input) => (input.kind === "start" ? [vaultRead, vaultRead] : []));
  r.driver.start();
  await r.clock.run(1_000);
  assert.deepEqual(r.stopped, ["restarting-too-often"]);
  assert.equal(r.starts, 4);
  assert.equal(r.log.count("rule-broken"), 4);
});

test("a throwing sink does not reach the core", async () => {
  const r = rig(onStart({ kind: "report-status", state: "synced", detail: {} } as never));
  r.driver.start();
  await r.clock.settle();
  assert.equal(r.log.count("sink-threw"), 1);
  assert.equal(r.starts, 1);
  assert.deepEqual(kinds(r.inputs), ["start", "effect-result"]);
});

test("a throwing durable effect gives no result: the machine starts again from a new store", async () => {
  let opened = 0;
  let overlapping = 0;
  const load = { kind: "load-durable" } as const;
  const commit = { kind: "device-commit", transaction: {} } as never;
  const r = rig(
    (input) => {
      if (input.kind === "start") return [load];
      if (input.kind !== "effect-result") return [];
      return input.result.effect === "load-durable" ? [commit] : [];
    },
    {
      ports: {
        ...PORTS,
        openStore: () => {
          opened++;
          overlapping++;
          assert.equal(overlapping, 1, "the earlier store is closed first");
          return {
            ...STORE,
            commit: () => {
              if (opened === 1) throw new Error("the disk is full");
            },
          };
        },
        closeStore: () => {
          overlapping--;
        },
      },
    },
  );
  r.driver.start();
  await r.clock.settle();
  assert.equal(r.starts, 2);
  assert.equal(opened, 2);
  const start = ["start", "effect-result"];
  assert.deepEqual(kinds(r.inputs), [...start, ...start, "effect-result"]);
});

test("a merge that throws is a conflict", async () => {
  const r = rig(onStart({ kind: "merge", input: {} } as never));
  r.driver.start();
  await r.clock.settle();
  const result = r.inputs[1];
  assert.ok(result?.kind === "effect-result");
  assert.deepEqual(result.result.value, { kind: "conflict", reason: "merge-failed" });
});

test("a send returns at once, and its answer is an input of its own", async () => {
  const r = rig(onStart(SEND));
  r.driver.start();
  await r.clock.settle();
  assert.deepEqual(kinds(r.inputs), ["start", "effect-result"]);
  r.exchanges[0]?.resolve(RESPONSE);
  await r.clock.settle();
  assert.deepEqual(kinds(r.inputs), ["start", "effect-result", "response"]);
});

test("after the reply timer an answer or a failure is dropped, so it cannot end a newer request", async () => {
  for (const late of [RESPONSE, null]) {
    const r = rig((input) => (input.kind === "start" || input.kind === "timer" ? [SEND] : []));
    r.driver.start();
    await r.clock.run(30_000);
    const timer = r.inputs.find((input) => input.kind === "timer");
    assert.deepEqual(timer, { kind: "timer", purpose: "reply", effect: 1 });
    assert.equal(r.exchanges[0]?.abandoned, true);
    const before = r.inputs.length;
    r.exchanges[0]?.resolve(late);
    await r.clock.settle();
    assert.equal(r.inputs.length, before);
    assert.equal(r.log.count("answer-dropped"), 1);
    r.exchanges[1]?.resolve(null);
    await r.clock.settle();
    assert.equal(r.inputs.at(-1)?.kind, "connection-lost");
  }
});

test("a transfer the reply timer ended lets the next effect leave, and its late result is dropped", async () => {
  const r = rig((input) =>
    input.kind === "start" || (input.kind === "timer" && input.purpose === "reply")
      ? [TRANSFER]
      : [],
  );
  r.driver.start();
  await r.clock.run(30_000);
  assert.equal(r.exchanges.length, 2);
  r.exchanges[0]?.resolve(RESPONSE);
  await r.clock.settle();
  assert.deepEqual(kinds(r.inputs), ["start", "timer"]);
  r.exchanges[1]?.resolve(RESPONSE);
  await r.clock.settle();
  const result = r.inputs.at(-1);
  assert.ok(result?.kind === "effect-result" && result.id === 2);
  assert.equal(r.starts, 1);
});

test("no local change starts in the background, and an unload ends the wait", async () => {
  let applied = 0;
  const apply = { kind: "vault-apply", intent: {} } as never;
  const make = () =>
    rig((input) => (input.kind === "connection-lost" ? [apply] : []), {
      holdChangesInBackground: true,
      vault: {
        beginStart: () => {},
        recover: async () => {},
        read: () => null,
        hash: () => null,
        list: () => [],
        applyIntent: () => {
          applied++;
          return { kind: "applied" };
        },
      },
    });
  const r = make();
  r.driver.start();
  await r.clock.settle();
  r.driver.feed({ kind: "app-state", state: "background" });
  r.driver.feed({ kind: "connection-lost" });
  await r.clock.run(60_000);
  r.driver.feed({ kind: "app-state", state: "network-regained" });
  await r.clock.settle();
  assert.equal(applied, 0);
  r.driver.feed({ kind: "app-state", state: "returned-to-app" });
  await r.clock.settle();
  assert.equal(applied, 1);

  const s = make();
  s.driver.start();
  await s.clock.settle();
  s.driver.feed({ kind: "app-state", state: "background" });
  s.driver.feed({ kind: "connection-lost" });
  await s.clock.settle();
  await s.driver.stop();
  assert.equal(applied, 1);
  assert.equal(s.clock.pending, 0);
});

test("an answer, a timer or an event after a stop reaches no one", async () => {
  const r = rig(onStart(SEND));
  r.driver.start();
  await r.clock.settle();
  await r.driver.stop();
  const before = r.inputs.length;
  r.exchanges[0]?.resolve(RESPONSE);
  r.driver.feed({ kind: "connection-lost" });
  await r.clock.run(600_000);
  assert.equal(r.inputs.length, before);
  assert.equal(r.clock.pending, 0);
});

const says = (state: string): Partial<DeviceEffect> =>
  ({ kind: "report-status", state, detail: {} }) as never;
const afterItSaid = (input: DeviceInput): boolean =>
  input.kind === "effect-result" && input.result.effect === "report-status";
/** A vault whose change ends when the test says so. */
function slowVault(): { vault: DriverOptions["vault"]; finish: () => void } {
  const out = {
    finish: () => {},
    vault: {
      beginStart: () => {},
      recover: async () => {},
      read: () => null,
      hash: () => null,
      list: () => [],
      applyIntent: () =>
        new Promise<{ kind: "applied" }>((resolve) => {
          out.finish = () => resolve({ kind: "applied" });
        }),
    },
  };
  return out;
}

test('a machine that says "syncing" with nothing under way is told as stalled, until it says otherwise', async () => {
  const told: boolean[] = [];
  // It says "syncing" at its start and then does nothing, until an event makes it say "synced".
  const r = rig(
    (input) =>
      input.kind === "start"
        ? [says("syncing")]
        : input.kind === "connection-lost"
          ? [says("synced")]
          : [],
    { onStalled: (stalled) => told.push(stalled) },
  );
  r.driver.start();
  await r.clock.run(STALL_LOOK_MS * (STALL_LOOKS - 1) + 1_000);
  assert.deepEqual(told, [], "not after fewer looks");
  assert.equal(r.driver.stalled, false);
  await r.clock.run(STALL_LOOK_MS);
  assert.deepEqual(told, [true]);
  assert.equal(r.driver.stalled, true);
  assert.equal(r.log.count("sync-stalled"), 1);
  await r.clock.run(600_000);
  assert.deepEqual(told, [true], "told once");
  r.driver.feed({ kind: "connection-lost" });
  await r.clock.settle();
  assert.deepEqual(told, [true, false], "another state ends it");
  assert.equal(r.driver.stalled, false);
  await r.clock.run(600_000);
  assert.deepEqual(told, [true, false]);
  assert.equal(r.starts, 1, "the machine is never restarted for it");
});

test("a machine at work is not stalled: an effect in flight, an answer waited for, a timer to try again", async () => {
  const told: boolean[] = [];
  const hooks = { onStalled: (stalled: boolean) => told.push(stalled) };
  const then =
    (effect: Partial<DeviceEffect>): Reaction =>
    (input) =>
      input.kind === "start" ? [says("syncing")] : afterItSaid(input) ? [effect] : [];
  // A change of the vault that takes long, as a large file or a phone in the background does.
  const slow = slowVault();
  const changing = rig(then({ kind: "vault-apply", intent: {} } as never), {
    ...hooks,
    vault: slow.vault,
  });
  changing.driver.start();
  await changing.clock.run(600_000);
  slow.finish();
  await changing.clock.settle();
  // A request whose answer has not come, and whose reply timer is far away.
  const far = { kind: "send", request: { nonce: {} }, replyTimeoutMs: 3_600_000 } as never;
  const asked = rig(then(far), hooks);
  asked.driver.start();
  await asked.clock.run(600_000);
  // A timer to try again.
  const retry = { kind: "schedule-timer", purpose: "retry", delayMs: 3_600_000 } as never;
  const waiting = rig(then(retry), hooks);
  waiting.driver.start();
  await waiting.clock.run(600_000);
  assert.deepEqual(told, []);
});

test("a stalled machine that gets on is no longer stalled, and one that ends takes its look with it", async () => {
  const told: boolean[] = [];
  const slow = slowVault();
  const r = rig(
    (input) =>
      input.kind === "start"
        ? [says("syncing")]
        : input.kind === "connection-lost"
          ? [{ kind: "vault-apply", intent: {} } as never]
          : [],
    { onStalled: (stalled) => told.push(stalled), vault: slow.vault },
  );
  r.driver.start();
  await r.clock.run(STALL_LOOK_MS * STALL_LOOKS + 1_000);
  assert.deepEqual(told, [true]);
  // It still says "syncing", and now that is true.
  r.driver.feed({ kind: "connection-lost" });
  await r.clock.run(STALL_LOOK_MS);
  assert.deepEqual(told, [true, false]);
  slow.finish();
  await r.clock.run(STALL_LOOK_MS * STALL_LOOKS + 1_000);
  assert.deepEqual(told, [true, false, true], "at rest again, it is told again");
  await r.driver.stop();
  assert.deepEqual(told, [true, false, true, false]);
  assert.equal(r.clock.pending, 0);
});

function timers() {
  const clock = new FakeClock(idle);
  const fired: [string, number][] = [];
  const gaps: number[] = [];
  const machine = new MachineTimers(clock, {
    fire: (purpose) => fired.push([purpose, clock.nowMs()]),
    gap: (ms) => gaps.push(ms),
  });
  machine.start();
  return { clock, fired, gaps, machine };
}

test("the periodic pull fires after its active time, and restarts when asked for again", async () => {
  const { clock, fired, machine } = timers();
  machine.schedule("periodic-pull", 270_000);
  await clock.run(100_000);
  machine.schedule("periodic-pull", 270_000);
  await clock.run(269_000);
  assert.deepEqual(fired, []);
  await clock.run(1_000);
  assert.deepEqual(fired, [["periodic-pull", 370_000]]);
});

test("suspended time does not count, whether the app was told or only the gap shows it", async () => {
  const told = timers();
  told.machine.schedule("periodic-pull", 270_000);
  await told.clock.run(200_000);
  told.machine.suspend();
  await told.clock.run(500_000);
  told.machine.resume();
  await told.clock.run(69_000);
  assert.deepEqual(told.fired, []);
  await told.clock.run(1_500);
  assert.equal(told.fired.length, 1);

  const silent = timers();
  silent.machine.schedule("periodic-pull", 270_000);
  await silent.clock.run(200_000);
  await silent.clock.suspend(3_600_000);
  assert.equal(silent.gaps.length, 1);
  assert.ok((silent.gaps[0] as number) >= 3_600_000 - 5_000);
  assert.deepEqual(silent.fired, []);
  await silent.clock.run(70_000);
  assert.equal(silent.fired.length, 1);
});

test("a timer asked for again replaces the one running for that purpose", async () => {
  const { clock, fired, machine } = timers();
  machine.schedule("retry", 30_000);
  await clock.run(20_000);
  machine.schedule("retry", 30_000);
  await clock.run(29_000);
  assert.deepEqual(fired, []);
  await clock.run(1_000);
  assert.deepEqual(fired, [["retry", 50_000]]);
  machine.schedule("reply", 10);
  machine.clear();
  await clock.run(60_000);
  assert.equal(fired.length, 1);
  assert.equal(clock.pending, 0);
});
