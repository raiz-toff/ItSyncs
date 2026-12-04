import assert from "node:assert/strict";
import { test } from "node:test";
import {
  encodeRequest,
  encodeResponse,
  type Hint,
  type Response,
  sha256,
  toMessageText,
  utf8Encode,
} from "@obsidockd/protocol";
import {
  type LatencyRange,
  liveConnectionId,
  type NetworkEvent,
  type NetworkHost,
  NetworkUsageError,
  SERVER_NODE,
  SimNetwork,
  type WireMessage,
} from "#src/network.js";
import { RandomStreams } from "#src/rng.js";
import { Scheduler } from "#src/scheduler.js";
import { Trace } from "#src/trace.js";
import { EPOCH, hint, pullRequest, rejection } from "./driver-kit.js";

interface Arrival {
  readonly at: number;
  readonly what: string;
  readonly value: unknown;
}

function harness(
  options: { seed?: number; latency?: LatencyRange; failureDetectMs?: number } = {},
) {
  const scheduler = new Scheduler<NetworkEvent>();
  const streams = new RandomStreams(options.seed ?? 7);
  const random = streams.register("network");
  const trace = new Trace({ hash: sha256, capture: true });
  const arrivals: Arrival[] = [];
  const down = new Set<string>();
  const note = (what: string, value: unknown): void => {
    arrivals.push({ at: scheduler.now, what, value });
  };
  const host: NetworkHost = {
    isUp: (node) => !down.has(node),
    requestArrived: (connection, token, body) => note("request", { connection, token, body }),
    responseArrived: (device, response: Response) => note(`response:${device}`, response),
    transferResponseArrived: (device, _connection, response) =>
      note(`transfer-response:${device}`, response),
    hintArrived: (device, value: Hint) => note(`hint:${device}`, value),
    capabilitiesArrived: (device, value) => note(`capabilities:${device}`, value),
    connectionFailed: (device, connection, kind) =>
      note(`failed:${device}:${kind}`, { connection }),
  };
  const network = new SimNetwork({
    timer: scheduler,
    random,
    host,
    record: (kind, fields) => trace.record(scheduler.now, kind, fields),
    latency: options.latency ?? { minMs: 5, maxMs: 5 },
    failureDetectMs: options.failureDetectMs ?? 1000,
  });
  network.addDevice("A");
  network.addDevice("B");
  const run = (): void => {
    scheduler.run((event) => network.handle(event.payload));
  };
  return { scheduler, streams, trace, arrivals, down, network, run };
}

function whats(arrivals: readonly Arrival[]): readonly string[] {
  return arrivals.map((arrival) => arrival.what);
}

function capture(network: SimNetwork): WireMessage[] {
  const seen: WireMessage[] = [];
  // A selector that never chooses, so it only observes.
  network.script(
    {
      where: (message) => {
        seen.push(message);
        return false;
      },
    },
    { kind: "drop" },
  );
  return seen;
}

function payloadOf<T>(arrival: Arrival | undefined): T {
  assert.ok(arrival !== undefined, "the message did not arrive");
  return arrival.value as T;
}

function bodyOf(arrival: Arrival | undefined): Record<string, unknown> {
  return payloadOf<{ body: Record<string, unknown> }>(arrival).body;
}

test("a request crosses as the codec's own bytes, and arrives as a new parsed value", () => {
  const { network, arrivals, run } = harness();
  const seen = capture(network);
  const request = pullRequest(41n);
  network.sendRequest("A", "secret-token", request);
  run();

  const expected = utf8Encode(
    toMessageText({ token: "secret-token", body: encodeRequest(request) }),
  );
  assert.deepEqual(seen[0]?.bytes, expected);

  const arrived = arrivals[0];
  assert.equal(arrived?.what, "request");
  const { token, body } = payloadOf<{ token: string; body: Record<string, unknown> }>(arrived);
  assert.equal(token, "secret-token");
  assert.notEqual(body, request);
  // The wire form: a counter is a decimal string, never the in-memory bigint.
  assert.deepEqual(body.nonce, { lineage: null, counter: "41" });
});

test("nothing outside the codec's schema can reach the server", () => {
  const { network, arrivals, run } = harness();
  const request = { ...pullRequest(1n), smuggled: "an in-memory field" };
  network.sendRequest("A", null, request);
  run();
  assert.equal(bodyOf(arrivals[0]).smuggled, undefined);
  assert.equal(bodyOf(arrivals[0]).kind, "pull");
});

test("a response is decoded by the real codec, so its counter is a bigint again", () => {
  const { network, arrivals, run } = harness();
  const connection = network.sendRequest("A", null, pullRequest(9n));
  run();
  const sent = rejection(9n);
  network.sendResponse(connection, sent);
  run();
  const received = arrivals[1]?.value as Response;
  assert.equal(arrivals[1]?.what, "response:A");
  assert.notEqual(received, sent);
  assert.equal(received.requestCounter, 9n);
  assert.deepEqual(received, sent);
});

test("a response the real codec refuses to encode never reaches the wire", () => {
  const { network, arrivals, run } = harness();
  const connection = network.sendRequest("A", null, pullRequest(1n));
  run();
  const incomplete = {
    kind: "push-result",
    version: 1,
    epoch: EPOCH,
    signedEpoch: null,
    requestCounter: 1n,
    results: [{ operationId: "not-checked", outcome: "committed" }],
  } as unknown as Response;
  assert.throws(() => network.sendResponse(connection, incomplete));
  assert.equal(network.inFlight, 0);
  assert.deepEqual(whats(arrivals), ["request"]);
});

test("the bytes on the wire equal what the codec encodes for a response", () => {
  const { network, run } = harness();
  const seen = capture(network);
  const connection = network.sendRequest("A", null, pullRequest(3n));
  run();
  network.sendResponse(connection, rejection(3n));
  run();
  const expected = utf8Encode(toMessageText({ token: null, body: encodeResponse(rejection(3n)) }));
  assert.deepEqual(seen[1]?.bytes, expected);
  assert.equal(seen[1]?.kind, "rejection");
});

test("a script drops the one chosen message, and the sender's transport reports the failure", () => {
  const { network, arrivals, run, scheduler } = harness();
  const fault = network.script({ channel: "request", kind: "pull", nth: 2 }, { kind: "drop" });
  network.sendRequest("A", null, pullRequest(1n));
  run();
  network.sendResponse(bodyConnection(arrivals[0]), rejection(1n));
  run();
  network.sendRequest("A", null, pullRequest(2n));
  run();
  assert.equal(fault.firedOn, 3);
  assert.deepEqual(whats(arrivals), ["request", "response:A", "failed:A:sync"]);
  assert.equal(arrivals[2]?.at, scheduler.now);
  assert.deepEqual(network.unfiredFaults(), []);
});

function bodyConnection(arrival: Arrival | undefined): string {
  return payloadOf<{ connection: string }>(arrival).connection;
}

test("a dropped response is reported as a failed connection, and a later request reconnects", () => {
  const { network, arrivals, run } = harness();
  network.script({ channel: "response" }, { kind: "drop" });
  const first = network.sendRequest("A", null, pullRequest(1n));
  run();
  network.sendResponse(first, rejection(1n));
  run();
  assert.deepEqual(whats(arrivals), ["request", "failed:A:sync"]);
  const second = network.sendRequest("A", null, pullRequest(2n));
  assert.notEqual(second, first);
});

test("a late answer on a connection that already failed is lost", () => {
  const { network, arrivals, run } = harness({ failureDetectMs: 10 });
  network.script({ channel: "request", nth: 2 }, { kind: "drop" });
  const connection = network.sendRequest("A", null, pullRequest(1n));
  network.sendRequest("A", null, pullRequest(2n));
  run();
  assert.deepEqual(whats(arrivals), ["request", "failed:A:sync"]);
  network.sendResponse(connection, rejection(1n));
  run();
  assert.deepEqual(whats(arrivals), ["request", "failed:A:sync"]);
});

test("a script delays the one chosen message by exactly the stated time", () => {
  const send = (delayMs: number | null): number | undefined => {
    const { network, arrivals, run } = harness({ latency: { minMs: 3, maxMs: 30 } });
    if (delayMs !== null) network.script({ kind: "pull" }, { kind: "delay", byMs: delayMs });
    network.sendRequest("A", null, pullRequest(1n));
    run();
    return arrivals[0]?.at;
  };
  const undelayed = send(null);
  assert.equal(send(250), (undelayed ?? 0) + 250);
});

test("a delayed message may be overtaken by a later one", () => {
  const { network, arrivals, run } = harness();
  network.script({ kind: "pull", nth: 1 }, { kind: "delay", byMs: 100 });
  network.sendRequest("A", null, pullRequest(1n));
  network.sendRequest("A", null, pullRequest(2n));
  run();
  const counters = arrivals.map(
    (arrival) => (bodyOf(arrival).nonce as { counter: string }).counter,
  );
  assert.deepEqual(counters, ["2", "1"]);
});

test("a script duplicates the one chosen message", () => {
  const { network, arrivals, run } = harness();
  network.script({ kind: "pull" }, { kind: "duplicate", copies: 2, gapMs: 3 });
  network.sendRequest("A", null, pullRequest(1n));
  network.sendRequest("A", null, pullRequest(2n));
  run();
  const counters = arrivals.map(
    (arrival) => (bodyOf(arrival).nonce as { counter: string }).counter,
  );
  assert.deepEqual(counters, ["1", "2", "1", "1"]);
  assert.equal((arrivals[3]?.at ?? 0) - (arrivals[2]?.at ?? 0), 3);
});

test("a script reorders the chosen message behind the next one on the same path", () => {
  const { network, arrivals, run } = harness();
  network.script({ kind: "pull", nth: 1 }, { kind: "reorder" });
  network.sendRequest("A", null, pullRequest(1n));
  network.sendRequest("A", null, pullRequest(2n));
  run();
  const counters = arrivals.map(
    (arrival) => (bodyOf(arrival).nonce as { counter: string }).counter,
  );
  assert.deepEqual(counters, ["2", "1"]);
});

test("a script rewrites fields of the chosen message's encoded body, and only that message", () => {
  const { network, arrivals, run } = harness();
  network.script(
    { kind: "pull", nth: 1 },
    { kind: "rewrite", set: [{ path: ["nonce", "counter"], value: "9" }] },
  );
  network.sendRequest("A", null, pullRequest(1n));
  network.sendRequest("A", null, pullRequest(2n));
  run();
  const counters = arrivals.map(
    (arrival) => (bodyOf(arrival).nonce as { counter: string }).counter,
  );
  assert.deepEqual(counters, ["9", "2"]);
});

test("a rewrite naming a field the body does not have is a script bug", () => {
  const { network, run } = harness();
  network.script({ kind: "pull" }, { kind: "rewrite", set: [{ path: ["nowhere"], value: 1 }] });
  assert.throws(() => network.sendRequest("A", null, pullRequest(1n)), NetworkUsageError);
  run();
  assert.throws(() => network.script({}, { kind: "rewrite", set: [] }), RangeError);
});

test("a rewrite marked add may give an object a field it did not have, and only at the end", () => {
  const { network, arrivals, run } = harness();
  network.script(
    { kind: "pull" },
    { kind: "rewrite", set: [{ path: ["nonce", "forged"], value: "x", add: true }] },
  );
  network.sendRequest("A", null, pullRequest(1n));
  run();
  assert.equal((bodyOf(arrivals[0] as never).nonce as { forged: string }).forged, "x");
  network.script(
    { kind: "pull" },
    { kind: "rewrite", set: [{ path: ["nowhere", "forged"], value: "x", add: true }] },
  );
  assert.throws(() => network.sendRequest("A", null, pullRequest(2n)), NetworkUsageError);
});

test("a held message is released at its deadline when nothing follows it", () => {
  const { network, arrivals, run } = harness();
  network.script({ kind: "pull" }, { kind: "reorder", maxHoldMs: 500 });
  network.sendRequest("A", null, pullRequest(1n));
  run();
  assert.deepEqual(whats(arrivals), ["request"]);
  assert.equal(arrivals[0]?.at, 505);
});

test("without a script every connection stays first-in, first-out under random latency", () => {
  for (let seed = 0; seed < 25; seed++) {
    const { network, arrivals, run } = harness({ seed, latency: { minMs: 1, maxMs: 500 } });
    for (let counter = 1n; counter <= 20n; counter++) {
      network.sendRequest("A", null, pullRequest(counter));
    }
    run();
    const counters = arrivals.map(
      (arrival) => (bodyOf(arrival).nonce as { counter: string }).counter,
    );
    assert.deepEqual(
      counters,
      Array.from({ length: 20 }, (_, index) => String(index + 1)),
    );
  }
});

test("a fault on one message does not change when any other message arrives", () => {
  const arrivalOfSecond = (scripted: boolean): number | undefined => {
    const { network, arrivals, run } = harness({ latency: { minMs: 1, maxMs: 500 } });
    if (scripted) network.script({ channel: "request", from: "A" }, { kind: "drop" });
    network.sendRequest("A", null, pullRequest(1n));
    network.sendRequest("B", null, pullRequest(2n));
    run();
    return arrivals.find((arrival) => arrival.what === "request")?.at;
  };
  assert.equal(arrivalOfSecond(true), arrivalOfSecondOnly());

  function arrivalOfSecondOnly(): number | undefined {
    const { network, arrivals, run } = harness({ latency: { minMs: 1, maxMs: 500 } });
    network.sendRequest("A", null, pullRequest(1n));
    network.sendRequest("B", null, pullRequest(2n));
    run();
    return arrivals.find((arrival) => bodyConnection(arrival).startsWith("sync:B"))?.at;
  }
});

test("the hint channel can be dropped while requests and responses keep flowing", () => {
  const { network, arrivals, run } = harness();
  const live = liveConnectionId("A");
  network.setHintChannel("A", "down");
  network.sendHint(live, hint(5n));
  const connection = network.sendRequest("A", null, pullRequest(1n));
  run();
  network.sendResponse(connection, rejection(1n));
  run();
  assert.deepEqual(whats(arrivals), ["request", "response:A"]);

  network.setHintChannel("A", "up");
  network.sendHint(live, hint(6n));
  run();
  assert.deepEqual(whats(arrivals), ["request", "response:A", "hint:A"]);
  assert.equal(payloadOf<Hint>(arrivals[2]).head, 6n);
});

test("dropping the hint channel loses hints already on the wire, for that device only", () => {
  const { network, arrivals, run } = harness();
  network.sendHint(liveConnectionId("A"), hint(1n));
  network.sendHint(liveConnectionId("B"), hint(2n));
  network.setHintChannel("A", "down");
  run();
  assert.deepEqual(whats(arrivals), ["hint:B"]);
});

test("a hint sent while its channel is down stays lost after the channel returns", () => {
  const { network, arrivals, run } = harness();
  network.setHintChannel("A", "down");
  network.sendHint(liveConnectionId("A"), hint(1n));
  network.setHintChannel("A", "up");
  run();
  assert.deepEqual(arrivals, []);
});

test("a lost hint never reports a failed connection", () => {
  const { network, arrivals, run } = harness();
  network.script({ channel: "hint" }, { kind: "drop" });
  network.sendHint(liveConnectionId("A"), hint(1n));
  run();
  assert.deepEqual(arrivals, []);
});

test("a server crash loses what it sent and what was on its way to it, and fails connections", () => {
  const { network, arrivals, run, down } = harness();
  const connection = network.sendRequest("A", null, pullRequest(1n));
  run();
  network.sendResponse(connection, rejection(1n));
  network.sendRequest("B", null, pullRequest(2n));
  down.add(SERVER_NODE);
  network.nodeDown(SERVER_NODE, "drop");
  assert.equal(network.inFlight, 0);
  run();
  assert.deepEqual(whats(arrivals), ["request", "failed:A:sync", "failed:B:sync"]);
});

test("T186 seed 20: the answer to a duplicated request never stands in for a later request's, so a crash still fails the connection", () => {
  const { network, arrivals, run, down } = harness();
  network.script({ kind: "pull", nth: 1 }, { kind: "duplicate" });
  const connection = network.sendRequest("A", null, pullRequest(1n));
  run();
  assert.deepEqual(whats(arrivals), ["request", "request"]);
  network.sendResponse(connection, rejection(1n));
  run();
  network.sendRequest("A", null, pullRequest(2n));
  // The server answers the copy of request 1 as well, after request 2 was sent.
  network.sendResponse(connection, rejection(1n));
  run();
  assert.deepEqual(whats(arrivals), ["request", "request", "response:A", "request", "response:A"]);
  // Request 2 is still unanswered when the server crashes, so A's transport must report it.
  down.add(SERVER_NODE);
  network.nodeDown(SERVER_NODE, "drop");
  run();
  assert.equal(arrivals.at(-1)?.what, "failed:A:sync");
});

test("a response sent before a crash can still arrive when the schedule says it does", () => {
  const { network, arrivals, run, down } = harness();
  const connection = network.sendRequest("A", null, pullRequest(1n));
  run();
  network.sendResponse(connection, rejection(1n));
  down.add(SERVER_NODE);
  network.nodeDown(SERVER_NODE, "deliver");
  run();
  assert.deepEqual(whats(arrivals), ["request", "response:A"]);
});

test("a device crash loses what is on its way to it, and reports nothing to anyone", () => {
  const { network, arrivals, run, down } = harness();
  const connection = network.sendRequest("A", null, pullRequest(1n));
  run();
  network.sendResponse(connection, rejection(1n));
  down.add("A");
  network.nodeDown("A", "drop");
  down.delete("A");
  run();
  assert.deepEqual(whats(arrivals), ["request"]);
});

test("a message to a node that is down is lost on arrival", () => {
  const { network, arrivals, run, down } = harness();
  network.sendRequest("A", null, pullRequest(1n));
  down.add(SERVER_NODE);
  run();
  assert.deepEqual(whats(arrivals), ["failed:A:sync"]);
});

test("a transfer runs on its own connection and fails on its own", () => {
  const { network, arrivals, run } = harness();
  network.script({ channel: "transfer-request" }, { kind: "drop" });
  const connection = network.sendTransfer("A", null, pullRequest(1n));
  assert.match(connection, /^transfer:A:/);
  run();
  assert.deepEqual(whats(arrivals), ["failed:A:transfer"]);
});

test("an answer on a connection that does not exist is lost, and a wrong channel is refused", () => {
  const { network, arrivals, run } = harness();
  network.sendResponse("sync:A:999", rejection(1n));
  run();
  assert.deepEqual(arrivals, []);
  assert.throws(
    () => network.sendResponse(liveConnectionId("A"), rejection(1n)),
    NetworkUsageError,
  );
  assert.throws(() => network.sendHint("sync:A:1", hint(1n)), NetworkUsageError);
  assert.throws(() => network.setHintChannel("nobody", "down"), NetworkUsageError);
});

test("a scripted fault that found no message is reported, and bad scripts are refused", () => {
  const { network } = harness();
  const fault = network.script({ kind: "push" }, { kind: "drop" });
  assert.deepEqual(network.unfiredFaults(), [fault]);
  assert.throws(() => network.script({ nth: 0 }, { kind: "drop" }), RangeError);
  assert.throws(() => network.script({}, { kind: "delay", byMs: 0 }), RangeError);
  assert.throws(() => network.script({}, { kind: "duplicate", copies: 0 }), RangeError);
  assert.throws(() => network.script({}, { kind: "reorder", maxHoldMs: 0 }), RangeError);
});

test("a device cannot take the server's name or join twice", () => {
  const { network } = harness();
  assert.throws(() => network.addDevice(SERVER_NODE), NetworkUsageError);
  assert.throws(() => network.addDevice("A"), NetworkUsageError);
});

test("latency must be a real interval of at least one millisecond", () => {
  assert.throws(() => harness({ latency: { minMs: 0, maxMs: 5 } }), RangeError);
  assert.throws(() => harness({ latency: { minMs: 9, maxMs: 5 } }), RangeError);
});

test("the same seed gives the same network trace, and another seed gives another", () => {
  const digest = (seed: number): string => {
    const { network, trace, run } = harness({ seed, latency: { minMs: 1, maxMs: 400 } });
    network.script({ kind: "pull", nth: 2 }, { kind: "duplicate" });
    for (let counter = 1n; counter <= 8n; counter++) {
      network.sendRequest("A", "token", pullRequest(counter));
      network.sendRequest("B", "token", pullRequest(counter));
    }
    run();
    return trace.digest;
  };
  assert.equal(digest(11), digest(11));
  assert.notEqual(digest(11), digest(12));
});
