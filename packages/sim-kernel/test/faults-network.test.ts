import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@obsidockd/protocol";
import { DeviceClocks } from "#src/clocks.js";
import {
  messageDelayFault,
  messageDuplicateFault,
  messageLossFault,
  messageReorderFault,
  networkFaults,
  type Odds,
  partitionFault,
} from "#src/faults/network-faults.js";
import { type FaultRegistration, FaultRegistry } from "#src/faults/registry.js";
import { NO_SERVER_STATE } from "#src/faults/restore-faults.js";
import {
  type NetworkEvent,
  type NetworkHost,
  type RandomMessageFaults,
  SERVER_NODE,
  SimNetwork,
} from "#src/network.js";
import { type RandomStream, RandomStreams } from "#src/rng.js";
import { Scheduler } from "#src/scheduler.js";
import { Trace } from "#src/trace.js";
import { hint, pullRequest } from "./driver-kit.js";

const ALWAYS: Odds = { numerator: 1, denominator: 1 };
const NEVER: Odds = { numerator: 0, denominator: 1 };
const HALF: Odds = { numerator: 1, denominator: 2 };
const LATENCY = 5;

type Act = { readonly type: "act"; readonly run: () => void };

interface Arrival {
  readonly at: number;
  readonly what: string;
  readonly counter: string | null;
}

/** A network with fault types installed through the registry, as the driver installs them. */
function harness(seed: number, registrations: readonly FaultRegistration[], enabled = true) {
  const scheduler = new Scheduler<NetworkEvent | Act>();
  const streams = new RandomStreams(seed);
  const trace = new Trace({ hash: sha256, capture: true });
  const arrivals: Arrival[] = [];
  const note = (what: string, counter: string | null = null): void => {
    arrivals.push({ at: scheduler.now, what, counter });
  };
  const host: NetworkHost = {
    isUp: () => true,
    requestArrived: (_connection, _token, body) => {
      const nonce = (body as { nonce?: { counter?: string } }).nonce;
      note("request", nonce?.counter ?? null);
    },
    responseArrived: (device) => note(`response:${device}`),
    transferResponseArrived: (device) => note(`transfer-response:${device}`),
    hintArrived: (device) => note(`hint:${device}`),
    capabilitiesArrived: (device) => note(`capabilities:${device}`),
    connectionFailed: (device, _connection, kind) => note(`failed:${device}:${kind}`),
  };
  const record = (kind: string, fields: Parameters<Trace["record"]>[2]) =>
    void trace.record(scheduler.now, kind, fields);
  const network = new SimNetwork({
    timer: scheduler,
    random: streams.register("network"),
    host,
    record,
    latency: { minMs: LATENCY, maxMs: LATENCY },
    failureDetectMs: 1000,
  });
  network.addDevice("A");
  network.addDevice("B");
  const registry = new FaultRegistry(streams, {
    registrations,
    enabled: enabled ? registrations.map((registration) => registration.id) : [],
  });
  const crashes = { addRandomCrashes: () => undefined };
  registry.install({
    network,
    crashes,
    clock: new DeviceClocks(),
    now: () => scheduler.now,
    record,
    server: NO_SERVER_STATE,
  });
  const at = (time: number, run: () => void): void => {
    scheduler.scheduleAt(time, { type: "act", run });
  };
  const run = (): void => {
    scheduler.run(({ payload }) => {
      if (payload.type === "act") payload.run();
      else network.handle(payload);
    });
  };
  const lost = (): readonly string[] =>
    trace.events
      .filter((event) => event.kind === "net-lost")
      .map((event) => String(event.fields.find(([key]) => key === "reason")?.[1]));
  return { scheduler, streams, trace, arrivals, network, at, run, lost };
}

/** The first seed whose stream draws match `pattern`, as `draw` makes them. */
function seedWhere(label: string, pattern: (random: RandomStream) => boolean): number {
  for (let seed = 1; seed < 10_000; seed++) {
    const random = new RandomStreams(seed).register(label);
    if (pattern(random)) return seed;
  }
  throw new Error(`no seed draws the pattern from ${label}`);
}

function requestsAt(arrivals: readonly Arrival[]): readonly [number, string | null][] {
  return arrivals
    .filter((arrival) => arrival.what === "request")
    .map((arrival) => [arrival.at, arrival.counter]);
}

test("FR-110 T179: message-loss loses a message, and the sender's transport reports the failure", () => {
  const { network, arrivals, run, lost, streams } = harness(3, [
    messageLossFault({ odds: ALWAYS }),
  ]);
  network.sendRequest("A", null, pullRequest(1n));
  run();
  assert.deepEqual(lost(), ["fault:message-loss"]);
  assert.deepEqual(
    arrivals.map((arrival) => [arrival.at, arrival.what]),
    [[1000, "failed:A:sync"]],
  );
  assert.equal(streams.stream("fault:message-loss").draws, 1);
});

test("FR-110 T179: a network fault that never fires changes no arrival, and still draws once per message", () => {
  const send = (h: ReturnType<typeof harness>) => {
    h.network.sendRequest("A", null, pullRequest(1n));
    h.network.sendHint("live:B", hint(4n));
    h.network.sendRequest("B", null, pullRequest(2n));
    h.run();
    return h.arrivals;
  };
  const quiet = [
    messageLossFault({ odds: NEVER }),
    messageDuplicateFault({ odds: NEVER }),
    messageReorderFault({ odds: NEVER }),
    messageDelayFault({ odds: NEVER }),
    partitionFault({ odds: NEVER }),
  ];
  const faulted = harness(4, quiet);
  assert.deepEqual(send(faulted), send(harness(4, [])));
  for (const registration of quiet) {
    assert.equal(faulted.streams.stream(`fault:${registration.id}`).draws, 3, registration.id);
  }
});

test("FR-110 T179: a disabled network fault type draws nothing and changes nothing", () => {
  const disabled = harness(4, networkFaults(), false);
  disabled.network.sendRequest("A", null, pullRequest(1n));
  disabled.run();
  const plain = harness(4, []);
  plain.network.sendRequest("A", null, pullRequest(1n));
  plain.run();
  assert.equal(disabled.trace.digest, plain.trace.digest);
});

test("FR-110 T179: message-duplicate delivers the message and then its copies", () => {
  const { network, arrivals, run, trace } = harness(5, [
    messageDuplicateFault({ odds: ALWAYS, maxCopies: 1, maxGapMs: 1 }),
  ]);
  network.sendRequest("A", null, pullRequest(7n));
  run();
  assert.deepEqual(requestsAt(arrivals), [
    [LATENCY, "7"],
    [LATENCY + 1, "7"],
  ]);
  const fault = trace.events.find((event) => event.kind === "net-fault");
  assert.deepEqual(fault?.fields, [
    ["message", 1],
    ["fault", "duplicate"],
    ["source", "fault:message-duplicate"],
  ]);
});

test("FR-110 T179: message-reorder lets the next message on the path overtake the held one", () => {
  const seed = seedWhere("fault:message-reorder", (random) => {
    const first = random.chance(1, 2);
    const second = random.chance(1, 2);
    return first && !second;
  });
  const { network, arrivals, run, lost } = harness(seed, [messageReorderFault({ odds: HALF })]);
  network.sendRequest("A", null, pullRequest(1n));
  network.sendRequest("A", null, pullRequest(2n));
  run();
  assert.deepEqual(requestsAt(arrivals), [
    [LATENCY, "2"],
    [LATENCY + 1, "1"],
  ]);
  assert.deepEqual(lost(), []);
});

test("FR-110 T179: message-reorder releases a held message after its longest hold", () => {
  const { network, arrivals, run } = harness(6, [
    messageReorderFault({ odds: ALWAYS, maxHoldMs: 300 }),
  ]);
  network.sendRequest("A", null, pullRequest(1n));
  run();
  assert.deepEqual(requestsAt(arrivals), [[300 + LATENCY, "1"]]);
});

test("FR-110 T179: message-delay makes a message arrive late, and a later one can overtake it", () => {
  const seed = seedWhere("fault:message-delay", (random) => {
    const first = random.chance(1, 2);
    if (!first) return false;
    random.nextInRange(100, 100);
    return !random.chance(1, 2);
  });
  const { network, arrivals, run } = harness(seed, [
    messageDelayFault({ odds: HALF, minMs: 100, maxMs: 100 }),
  ]);
  network.sendRequest("A", null, pullRequest(1n));
  network.sendRequest("B", null, pullRequest(2n));
  run();
  assert.deepEqual(requestsAt(arrivals), [
    [LATENCY, "2"],
    [LATENCY + 100, "1"],
  ]);
});

test("FR-110 T179: partition cuts one device off in both directions, loses what was on the wire, then heals", () => {
  // Draws: the hint does not start a partition, A's request does (with its length), and the two
  // messages sent while A is cut off from B's side and after it heals do not.
  const seed = seedWhere("fault:partition", (random) => {
    if (random.chance(1, 2)) return false;
    if (!random.chance(1, 2)) return false;
    random.nextInRange(100, 100);
    return !random.chance(1, 2) && !random.chance(1, 2);
  });
  const { network, arrivals, run, at, lost, streams, trace } = harness(seed, [
    partitionFault({ odds: HALF, minMs: 100, maxMs: 100 }),
  ]);
  at(0, () => {
    network.sendHint("live:A", hint(1n)); // On the wire when the link goes down.
    network.sendRequest("A", null, pullRequest(1n)); // Takes the link down.
  });
  at(50, () => {
    network.sendRequest("A", null, pullRequest(2n)); // Lost without a draw.
    network.sendRequest("B", null, pullRequest(3n)); // B's link is up.
  });
  at(150, () => network.sendHint("live:A", hint(2n))); // The link is back.
  run();

  assert.deepEqual(lost(), ["fault:partition", "fault:partition", "fault:partition"]);
  assert.deepEqual(
    arrivals.filter((arrival) => !arrival.what.startsWith("failed")).map((a) => [a.at, a.what]),
    [
      [50 + LATENCY, "request"],
      [150 + LATENCY, "hint:A"],
    ],
  );
  assert.deepEqual(requestsAt(arrivals), [[50 + LATENCY, "3"]]);
  assert.ok(arrivals.some((arrival) => arrival.what === "failed:A:sync"));
  assert.equal(streams.stream("fault:partition").draws, 5);
  const started = trace.events.filter((event) => event.kind === "fault-partition");
  assert.deepEqual(
    started.map((event) => event.fields),
    [
      [
        ["device", "A"],
        ["until", 100],
      ],
    ],
  );
});

test("FR-110 T179: a scripted fault takes precedence over a random one, and the random one still draws", () => {
  const { network, arrivals, run, lost, streams } = harness(8, [
    messageLossFault({ odds: ALWAYS }),
  ]);
  network.script({ channel: "request", from: "A" }, { kind: "delay", byMs: 20 });
  network.sendRequest("A", null, pullRequest(1n));
  run();
  assert.deepEqual(requestsAt(arrivals), [[LATENCY + 20, "1"]]);
  assert.deepEqual(lost(), []);
  assert.equal(streams.stream("fault:message-loss").draws, 1);
});

test("FR-110 T179: of two random faults on one message, a loss wins and both streams draw", () => {
  const { network, run, lost, streams } = harness(9, [
    messageDelayFault({ odds: ALWAYS, minMs: 10, maxMs: 10 }),
    messageLossFault({ odds: ALWAYS }),
  ]);
  network.sendRequest("A", null, pullRequest(1n));
  run();
  assert.deepEqual(lost(), ["fault:message-loss"]);
  assert.equal(streams.stream("fault:message-delay").draws, 2);
  assert.equal(streams.stream("fault:message-loss").draws, 1);
});

test("FR-110 T179: the heal phase ends every random network fault", () => {
  const { network, arrivals, run, lost } = harness(10, [messageLossFault({ odds: ALWAYS })]);
  network.restore();
  network.sendRequest("A", null, pullRequest(1n));
  run();
  assert.deepEqual(lost(), []);
  assert.deepEqual(requestsAt(arrivals), [[LATENCY, "1"]]);
});

test("FR-110 T179: a later feature's fault type acts on the network through the same extension point", () => {
  const source: RandomMessageFaults = {
    id: "later-feature-fault",
    decide: (message) => (message.from === SERVER_NODE ? { kind: "drop" } : null),
  };
  const { network, run, lost } = harness(11, [
    { id: "later-feature-fault", install: (context) => context.network.addRandomFaults(source) },
  ]);
  network.sendHint("live:A", hint(1n));
  network.sendRequest("A", null, pullRequest(1n));
  run();
  assert.deepEqual(lost(), ["fault:later-feature-fault"]);
});

test("FR-110 T179: network fault rates outside their ranges are refused", () => {
  assert.throws(() => messageLossFault({ odds: { numerator: 2, denominator: 1 } }), RangeError);
  assert.throws(() => messageDuplicateFault({ maxCopies: 0 }), RangeError);
  assert.throws(() => messageReorderFault({ maxHoldMs: 0 }), RangeError);
  assert.throws(() => messageDelayFault({ minMs: 10, maxMs: 5 }), RangeError);
  assert.throws(() => partitionFault({ odds: { numerator: 1, denominator: 0 } }), RangeError);
});

/** Busy traffic in both directions under every network fault at once. */
function busy(seed: number) {
  const registrations: readonly FaultRegistration[] = [
    messageLossFault({ odds: { numerator: 1, denominator: 6 } }),
    messageDuplicateFault({ odds: { numerator: 1, denominator: 6 } }),
    messageReorderFault({ odds: { numerator: 1, denominator: 6 }, maxHoldMs: 200 }),
    messageDelayFault({ odds: { numerator: 1, denominator: 6 }, maxMs: 500 }),
    partitionFault({ odds: { numerator: 1, denominator: 20 }, minMs: 50, maxMs: 300 }),
  ];
  const h = harness(seed, registrations);
  for (let round = 0; round < 40; round++) {
    h.at(round * 25, () => {
      h.network.sendRequest(round % 2 === 0 ? "A" : "B", null, pullRequest(BigInt(round + 1)));
      h.network.sendHint(round % 3 === 0 ? "live:B" : "live:A", hint(BigInt(round)));
    });
  }
  h.run();
  const sources = new Set(
    h.trace.events
      .filter((event) => event.kind === "net-fault")
      .map((event) => String(event.fields.find(([key]) => key === "source")?.[1])),
  );
  return { digest: h.trace.digest, sources, registrations };
}

test("FR-110 FR-112 T179: every network fault together is a pure function of the seed", () => {
  const first = busy(21);
  assert.equal(busy(21).digest, first.digest);
  assert.notEqual(busy(22).digest, first.digest);
  assert.deepEqual(
    [...first.sources].sort(),
    first.registrations.map((registration) => `fault:${registration.id}`).sort(),
  );
});
