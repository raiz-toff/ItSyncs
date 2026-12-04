/** The reply timer (FR-145): a request or transfer with no reply is treated as a lost connection. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentHash,
  type Response,
  sha256ContentHash,
  type TransferRequest,
} from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  REPLY_TIMEOUT_MS,
  RETRY_BACKOFF_CAP_MS,
  RETRY_DELAY_MS,
  retryDelayMs,
} from "#src/settings.js";
import { lostDevice, ReconcileServer } from "./cold-start-harness.js";
import { A_MD, C2, E1, F1, hashOf, page, pos, pushResult, Rig, rev, text } from "./harness.js";

type Timer = Extract<DeviceEffect, { kind: "schedule-timer" }>;

const timersOf = (rig: Rig, purpose: Timer["purpose"]): Timer[] =>
  rig.emitted.filter((e): e is Timer => e.kind === "schedule-timer" && e.purpose === purpose);

const pushes = (rig: Rig) => rig.sent.filter((r) => r.kind === "push");

/** The ID of the newest `send` or `transfer`, whose reply timer the driver started. */
function lastRequestEffect(rig: Rig): number {
  const effect = rig.emitted.findLast((e) => e.kind === "send" || e.kind === "transfer");
  assert.ok(effect !== undefined);
  return effect.id;
}

/** The reply timer of the newest request fires, as the driver delivers it. */
function expire(rig: Rig, effect = lastRequestEffect(rig)): void {
  rig.input({ kind: "timer", purpose: "reply", effect });
}

/** A synced device whose edit of F1 is pushed and not yet answered. */
function editRig(): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.equal(rig.lastSent().kind, "push");
  return rig;
}

function committed(rig: Rig): Response {
  const [op] = rig.lastOps();
  assert.ok(op !== undefined);
  return pushResult(rig.counter(), [
    {
      operationId: op.operationId,
      outcome: "committed",
      revision: rev("R2"),
      contentHash: hashOf(C2),
      position: pos(101),
      file: F1,
      currentPath: A_MD,
    },
  ]);
}

/** What a timeout must leave alone: the queue, staged content, bindings and the local file. */
function durable(rig: Rig) {
  const snapshot = rig.snapshot();
  return {
    queue: snapshot.queue,
    staged: snapshot.staged,
    bindings: snapshot.bindings,
    file: rig.read(A_MD),
  };
}

test("FR-145: every sequenced request carries the reply timeout, with no extra effect before it", () => {
  const rig = editRig();
  const sends = rig.emitted.filter((e) => e.kind === "send");
  assert.ok(sends.length >= 2);
  for (const effect of sends) assert.equal(effect.replyTimeoutMs, REPLY_TIMEOUT_MS);
  assert.equal(timersOf(rig, "reply").length, 0, "the driver starts the timer, not an effect");
  assert.equal(REPLY_TIMEOUT_MS, 30_000);
  assert.deepEqual(rig.state.reply.guards, {
    kind: "request",
    counter: rig.counter(),
    effect: lastRequestEffect(rig),
  });
});

test("FR-145: an expiry of an earlier request's timer cannot expire the request now outstanding", () => {
  const rig = editRig();
  const sends = rig.emitted.filter((e) => e.kind === "send");
  const earlier = sends.at(-2);
  assert.ok(earlier !== undefined);
  expire(rig, earlier.id);
  assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "reply-timer-disarmed" });
  assert.equal(rig.state.awaiting?.counter, rig.counter(), "still outstanding");
  rig.input({ kind: "timer", purpose: "reply" });
  assert.equal(rig.state.awaiting?.counter, rig.counter(), "a timer naming no effect is ignored");
  expire(rig);
  assert.equal(rig.state.awaiting, null, "its own timer expires it");
});

test("FR-145: the matching response disarms the timer, and its later firing changes nothing", () => {
  const rig = editRig();
  const push = lastRequestEffect(rig);
  rig.input({ kind: "response", response: committed(rig) });
  rig.answerPulls(pos(101));
  assert.equal(rig.state.reply.guards, null);
  const sent = rig.sent.length;
  const before = durable(rig);
  expire(rig, push);
  assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "reply-timer-disarmed" });
  expire(rig);
  assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "reply-timer-disarmed" });
  assert.equal(rig.sent.length, sent, "nothing is sent");
  assert.equal(rig.state.work.offline, false, "the connection is not reset");
  assert.deepEqual(durable(rig), before);
});

test("FR-145, FR-043: an expired push is retried as after a lost connection, with the same operation ID and a higher counter", () => {
  const rig = editRig();
  const first = pushes(rig).at(-1);
  assert.ok(first?.kind === "push");
  const before = durable(rig);
  const retries = timersOf(rig, "retry").length;
  expire(rig);
  // Exactly the lost-connection path: nothing outstanding, offline until the retry timer.
  assert.equal(rig.state.awaiting, null);
  assert.equal(rig.state.work.offline, true);
  assert.equal(timersOf(rig, "retry").length, retries + 1);
  assert.equal(timersOf(rig, "retry").at(-1)?.delayMs, RETRY_DELAY_MS);
  assert.equal(pushes(rig).length, 1, "nothing is sent before the retry timer");
  // FR-042: a timeout clears no edit and changes no local file and no queue content.
  assert.deepEqual(durable(rig), before);
  assert.equal(rig.snapshot().state.outstanding?.kind, "push", "the push stays outstanding");

  rig.input({ kind: "timer", purpose: "retry" });
  const retry = pushes(rig).at(-1);
  assert.ok(retry?.kind === "push" && retry !== first);
  assert.deepEqual(
    retry.operations.map((op) => op.operationId),
    first.operations.map((op) => op.operationId),
  );
  assert.ok(retry.nonce.counter > first.nonce.counter);
  rig.input({ kind: "response", response: committed(rig) });
  rig.answerPulls(pos(101));
  assert.equal(rig.queue().length, 0);
  assert.equal(rig.state.reply.expiries, 0, "a valid response ends the back-off");
});

test("FR-145, FR-014: a response with another counter is ignored and the timer still fires on time", () => {
  const rig = editRig();
  const counter = rig.counter();
  const guards = rig.state.reply.guards;
  const forged = { ...committed(rig), requestCounter: (counter + 7n) as never };
  rig.input({ kind: "response", response: forged });
  assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "unmatched-response" });
  assert.deepEqual(rig.state.reply.guards, guards, "the timer is neither disarmed nor restarted");
  assert.equal(rig.state.awaiting?.counter, counter);
  assert.equal(rig.state.work.offline, false, "the connection is not reset");
  assert.equal(lastRequestEffect(rig), guards?.effect, "nothing was sent that restarts it");
  expire(rig);
  assert.equal(rig.state.awaiting, null, "the request expired");
  assert.equal(rig.state.work.offline, true);
});

test("FR-145: consecutive expiries double the retry wait up to the cap, and a valid response resets it", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 40].map(retryDelayMs),
    [30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000],
  );
  assert.equal(RETRY_BACKOFF_CAP_MS, 300_000);
  const rig = editRig();
  const waits: number[] = [];
  for (let i = 0; i < 6; i++) {
    expire(rig);
    waits.push(timersOf(rig, "retry").at(-1)?.delayMs ?? -1);
    rig.input({ kind: "timer", purpose: "retry" });
    assert.equal(rig.state.awaiting?.kind, "push", "the push is sent again");
  }
  assert.deepEqual(waits, [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
  rig.input({ kind: "response", response: committed(rig) });
  rig.answerPulls(pos(101));
  assert.equal(rig.state.reply.expiries, 0);
  // The next request starts again from the plain retry wait.
  rig.input({ kind: "app-state", state: "returned-to-app" });
  assert.equal(rig.state.awaiting?.kind, "pull");
  expire(rig);
  assert.equal(timersOf(rig, "retry").at(-1)?.delayMs, RETRY_DELAY_MS);
  assert.equal(rig.state.work.pullDue, true, "the lost pull is due again");
});

test("FR-145: a lost connection between expiries neither counts nor resets the back-off", () => {
  const rig = editRig();
  expire(rig);
  rig.input({ kind: "timer", purpose: "retry" });
  rig.input({ kind: "connection-lost" });
  assert.equal(rig.state.reply.expiries, 1);
  assert.equal(timersOf(rig, "retry").at(-1)?.delayMs, RETRY_DELAY_MS);
  rig.input({ kind: "timer", purpose: "retry" });
  expire(rig);
  assert.equal(rig.state.reply.expiries, 2);
  assert.equal(timersOf(rig, "retry").at(-1)?.delayMs, 60_000);
});

test("FR-145, FR-062: an expired cold-start request is sent again with the same cold-start ID", () => {
  const rig = lostDevice(new Rig());
  const begin = rig.lastSent();
  assert.ok(begin.kind === "cold-start-begin");
  expire(rig);
  assert.equal(rig.state.phase.kind, "cold-start");
  assert.equal(rig.state.awaiting, null);
  assert.equal(rig.sent.length, 1, "nothing is sent before the retry timer");
  rig.input({ kind: "timer", purpose: "retry" });
  const again = rig.lastSent();
  assert.ok(again.kind === "cold-start-begin" && again !== begin);
  assert.equal(again.coldStartId, begin.coldStartId);
  assert.ok(again.nonce.counter > begin.nonce.counter);
  const server = new ReconcileServer();
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(rig.state.phase.kind, "running");
  assert.equal(rig.state.reply.expiries, 0);
});

// Transfers, with time: a small driver that keeps one timer per purpose, a later request for the
// same purpose replacing it, as the driver contract states. It starts the reply timer as each
// `send` or `transfer` leaves and answers transfers after a delay.

const CONTENT = "abcdefghij"; // 3 chunks of 4, 4 and 2 bytes

interface InFlight {
  readonly effect: Extract<DeviceEffect, { kind: "transfer" }>;
  readonly at: number;
}

class Clock {
  now = 0;
  readonly timers = new Map<string, { at: number; effect?: number }>();
  inFlight: InFlight | null = null;
  /** Transfers sent, with the time each left. */
  readonly sentAt: { readonly request: TransferRequest; readonly at: number }[] = [];
  readonly expired: number[] = [];
  readonly rig: Rig;
  /** The delay before a transfer is answered, or null when it is never answered. */
  readonly latency: (request: TransferRequest, nth: number) => number | null;

  constructor(rig: Rig, latency: (request: TransferRequest, nth: number) => number | null) {
    this.rig = rig;
    this.latency = latency;
  }

  /** Responses to sequenced requests, delivered as soon as the lane is idle. */
  readonly answers: Response[] = [];

  /**
   * Performs every effect that is due now. A transfer stays in flight until it is answered. A pull
   * is answered at once with an empty page; a push is left unanswered.
   */
  run(): void {
    for (let guard = 0; guard < 10_000; guard++) {
      const effect = this.rig.open;
      if (effect === null) {
        const answer = this.answers.shift();
        if (answer === undefined) return;
        this.rig.step({ kind: "response", response: answer });
        continue;
      }
      if (effect.kind === "send" && effect.request.kind === "pull") {
        const sync = this.rig.snapshot().state;
        const start = sync.cursor ?? pos(100);
        const end = sync.seen !== null && sync.seen.seq > start.seq ? sync.seen : start;
        this.answers.push(page(effect.request.nonce.counter, [], { start, end, head: end }));
      }
      if (effect.kind === "schedule-timer") {
        this.timers.set(effect.purpose, { at: this.now + effect.delayMs });
      }
      if (effect.kind === "send" || effect.kind === "transfer") {
        this.timers.set("reply", { at: this.now + effect.replyTimeoutMs, effect: effect.id });
      }
      if (effect.kind === "transfer") {
        this.rig.open = null;
        const nth = this.sentAt.filter((s) => s.request.kind === effect.request.kind).length;
        this.sentAt.push({ request: effect.request, at: this.now });
        const delay = this.latency(effect.request, nth);
        this.inFlight = delay === null ? null : { effect, at: this.now + delay };
        return;
      }
      const result = this.rig.perform(effect);
      this.rig.open = null;
      this.rig.step({ kind: "effect-result", id: effect.id, result });
    }
    throw new Error("the device never became quiet");
  }

  /** Lets `ms` of machine time pass, delivering answers and timers in time order, until `done`. */
  advance(ms: number, done: () => boolean = () => false): void {
    const target = this.now + ms;
    for (let guard = 0; guard < 10_000; guard++) {
      if (done()) return;
      const answer = this.inFlight?.at ?? Number.POSITIVE_INFINITY;
      let timer: [string, { at: number; effect?: number }] | null = null;
      for (const entry of this.timers)
        if (timer === null || entry[1].at < timer[1].at) timer = entry;
      const due = timer?.[1].at ?? Number.POSITIVE_INFINITY;
      const next = Math.min(answer, due);
      if (next > target) break;
      this.now = next;
      if (this.inFlight !== null && answer <= due) {
        const { effect } = this.inFlight;
        this.inFlight = null;
        const result = this.rig.perform(effect);
        this.rig.step({ kind: "effect-result", id: effect.id, result });
      } else if (timer !== null) {
        this.timers.delete(timer[0]);
        const [purpose, { effect }] = timer;
        if (purpose === "reply" && this.rig.state.reply.guards?.effect === effect) {
          this.expired.push(this.now);
        }
        this.rig.step({
          kind: "timer",
          purpose: purpose as Timer["purpose"],
          ...(effect === undefined ? {} : { effect }),
        });
      }
      this.run();
    }
    this.now = target;
  }
}

/** Takes chunks and answers status, as the server does. */
function uploadServer(): (request: TransferRequest) => Response | null {
  const received = new Map<number, Uint8Array>();
  const complete = (): boolean => received.size === 3;
  return (request) => {
    const base = { version: 1, epoch: E1, signedEpoch: null, requestCounter: null } as const;
    const receivedChunks = [...received.keys()].sort();
    if (request.kind === "upload-status") {
      return {
        ...base,
        kind: "upload-status",
        state: complete() ? "complete" : "open",
        receivedChunks,
      };
    }
    if (request.kind !== "upload-chunk") return null;
    const bytes = Uint8Array.from(Buffer.from(request.bytes, "base64"));
    if (sha256ContentHash(bytes) === request.chunkHash) received.set(request.index, bytes);
    return {
      ...base,
      kind: "upload-chunk",
      accepted: true,
      state: complete() ? "complete" : "open",
      receivedChunks: [...received.keys()].sort(),
    };
  };
}

/** A device that has been told to upload CONTENT in 3 chunks, its push answered `content-missing`. */
function uploading(latency: (request: TransferRequest, nth: number) => number | null): Clock {
  const rig = Rig.synced({ chunkSize: 4 }).ready();
  rig.vault.userSave(A_MD, text(CONTENT));
  rig.deliverEvents();
  const [op] = rig.lastOps();
  assert.ok(op !== undefined);
  rig.respondTransfer = uploadServer();
  const clock = new Clock(rig, latency);
  rig.step({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: op.operationId,
        outcome: "content-missing",
        missingContent: [hashOf(CONTENT)],
      },
    ]),
  });
  clock.run();
  return clock;
}

const chunks = (clock: Clock, index: number) =>
  clock.sentAt.filter((s) => s.request.kind === "upload-chunk" && s.request.index === index);

test("FR-145: a slow multi-chunk transfer that keeps making progress does not time out", () => {
  // Each chunk takes 20 s, so the whole upload takes far longer than the timer.
  const clock = uploading(() => 20_000);
  clock.advance(200_000, () => clock.rig.state.work.uploads.length === 0);
  assert.deepEqual(clock.expired, []);
  for (const index of [0, 1, 2]) assert.equal(chunks(clock, index).length, 1, `chunk ${index}`);
  const last = clock.sentAt.at(-1);
  assert.ok(last !== undefined && last.at - (clock.sentAt[0]?.at ?? 0) > REPLY_TIMEOUT_MS);
  assert.equal(clock.rig.state.work.uploads.length, 0, "the upload finished");
  assert.equal(clock.rig.lastSent().kind, "push", "and the push is retried");
  assert.equal(clock.rig.state.reply.expiries, 0);
});

test("FR-145: a stalled transfer times out from its last progress and is retried; its late answer is ignored", () => {
  const before: { hash: ContentHash | null } = { hash: null };
  // The first send of chunk 1 is never answered; everything else takes 5 s.
  const clock = uploading((request, nth) =>
    request.kind === "upload-chunk" && request.index === 1 && nth === 1 ? null : 5_000,
  );
  const queue = clock.rig.queue();
  before.hash = queue[0]?.contentHash ?? null;
  clock.advance(200_000, () => clock.rig.state.work.uploads.length === 0);
  const stalled = chunks(clock, 1)[0];
  assert.ok(stalled !== undefined);
  assert.deepEqual(clock.expired, [stalled.at + REPLY_TIMEOUT_MS], "30 s after chunk 1 left");
  assert.equal(chunks(clock, 1).length, 2, "chunk 1 is sent again");
  assert.equal(chunks(clock, 0).length, 1, "the chunk already taken is not");
  assert.equal(clock.rig.state.work.uploads.length, 0, "the upload finished");
  assert.equal(clock.rig.queue()[0]?.contentHash, before.hash, "the queue is unchanged");
  assert.equal(clock.rig.read(A_MD), CONTENT, "the local file is unchanged");
  // The stalled transfer's answer, arriving late, is not for any effect in flight.
  const late = clock.rig.emitted.find(
    (e) => e.kind === "transfer" && e.request === stalled.request,
  );
  assert.ok(late !== undefined);
  clock.rig.step({
    kind: "effect-result",
    id: late.id,
    result: { effect: "transfer", value: null },
  });
  assert.deepEqual(clock.rig.state.lastNote, { note: "ignored", reason: "unknown-effect" });
});

test("FR-145: a transfer answered in time disarms its timer", () => {
  const clock = uploading(() => 1_000);
  clock.advance(5_000);
  assert.equal(clock.rig.state.reply.guards?.kind, "request", "only the retried push is guarded");
  assert.deepEqual(clock.expired, []);
});
