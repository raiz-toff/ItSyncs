/**
 * Live updates under the FR-122 reference conditions (T198).
 *
 * The device runs against a timed model of the network and the server: a one-way latency of
 * 250 ms with no loss, duplication or reordering, every local step (each effect the device emits
 * other than a request) completing in 20 ms, the server answering a request after its own steps of
 * 20 ms each with no other request waiting, and one journal entry whose content fits in one chunk.
 * The server flushes the entry at time 0 and sends the hint then, so a pull that reaches the
 * server before time 0 cannot carry the entry.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hint, Response, SequencedRequest } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import type { DeviceInput } from "#src/machine.js";
import { A_MD, C1, C2, E1, entry, page, pos, Rig, serveContents } from "./harness.js";

const LATENCY_MS = 250;
const STEP_MS = 20;
/**
 * Server steps per request: more than the server-core pipeline uses for a pull page or one
 * download chunk (accept, read the facts, read the page or the chunk, sign), so the model is never
 * faster than the server.
 */
const SERVER_STEPS = 8;
const SERVER_MS = SERVER_STEPS * STEP_MS;
const BOUND_MS = 5_000;

interface Event {
  readonly at: number;
  readonly order: number;
  readonly input: () => DeviceInput;
}

/** A device whose effects take the reference times, driven event by event. */
class Timed {
  now = 0;
  #order = 0;
  readonly events: Event[] = [];
  /** When the entry's content was in the local file, and when the cursor passed it. */
  appliedAt: number | null = null;
  cursorAt: number | null = null;
  readonly rig: Rig;
  /** The server's answer to a request that reaches it at `arrival`. */
  readonly answer: (request: SequencedRequest, arrival: number) => Response;

  constructor(rig: Rig, answer: (request: SequencedRequest, arrival: number) => Response) {
    this.rig = rig;
    this.answer = answer;
  }

  at(at: number, input: () => DeviceInput): void {
    this.events.push({ at, order: this.#order++, input });
  }

  /** Steps the device with one input at the current time, and schedules what it emitted. */
  deliver(input: DeviceInput): void {
    for (const effect of this.rig.step(input)) this.schedule(effect);
    if (this.appliedAt === null && this.rig.read(A_MD) === C2) this.appliedAt = this.now;
    if (this.cursorAt === null && this.rig.snapshot().state.cursor?.seq === 101n) {
      this.cursorAt = this.now;
    }
  }

  schedule(effect: DeviceEffect): void {
    const rig = this.rig;
    const result = () => {
      const value = rig.perform(effect);
      rig.open = null;
      return { kind: "effect-result", id: effect.id, result: value } as DeviceInput;
    };
    if (effect.kind === "send") {
      // The request leaves at once; its response comes back after the round trip.
      const response = this.answer(effect.request, this.now + LATENCY_MS);
      this.at(this.now + STEP_MS, result);
      this.at(this.now + 2 * LATENCY_MS + SERVER_MS, () => ({ kind: "response", response }));
    } else if (effect.kind === "transfer") {
      this.at(this.now + 2 * LATENCY_MS + SERVER_MS, result);
    } else {
      this.at(this.now + STEP_MS, result);
    }
  }

  /** Runs every event due up to `until`, in time order. */
  run(until: number): void {
    for (;;) {
      this.events.sort((a, b) => a.at - b.at || a.order - b.order);
      const next = this.events[0];
      if (next === undefined || next.at > until) return;
      this.events.shift();
      this.now = next.at;
      this.deliver(next.input());
    }
  }
}

const hint: Hint = { kind: "hint", vault: "vault-1", epoch: E1, head: 101n as never };

/** The server's journal: the entry at 101 is flushed at time 0. */
function server(request: SequencedRequest, arrival: number): Response {
  const counter = request.nonce.counter;
  return arrival >= 0
    ? page(counter, [entry({ seq: 101, content: C2 })], { end: pos(101), head: pos(101) })
    : page(counter, [], { end: pos(100), head: pos(100) });
}

/** A ready, synced device, holding C1 at notes/a.md, idle at time 0. */
function idleDevice(): Timed {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.ready();
  return new Timed(rig, server);
}

test("FR-122: under the reference conditions an idle device applies a hinted change within 5,000 ms", () => {
  const timed = idleDevice();
  assert.equal(timed.rig.read(A_MD), C1);
  timed.at(LATENCY_MS, () => ({ kind: "hint", hint }));
  timed.run(60_000);
  assert.ok(timed.appliedAt !== null, "the change was applied");
  assert.ok(timed.appliedAt <= BOUND_MS, `applied at ${timed.appliedAt} ms`);
  assert.ok(
    timed.cursorAt !== null && timed.cursorAt <= BOUND_MS,
    `cursor at ${timed.cursorAt} ms`,
  );
  assert.equal(timed.rig.sent.filter((r) => r.kind === "pull").length, 2, "one pull for the hint");
});

test("FR-122: a hint during an outstanding request pulls as soon as its response is handled, within 5,000 ms", () => {
  const timed = idleDevice();
  const rig = timed.rig;
  // A periodic pull that reached the server just before the flush is still outstanding when the
  // hint arrives. Its page cannot carry the entry, so the hint must cause one more pull.
  timed.now = -300;
  timed.deliver({ kind: "timer", purpose: "periodic-pull" });
  timed.at(LATENCY_MS, () => ({ kind: "hint", hint }));
  timed.run(LATENCY_MS);
  assert.equal(rig.state.awaiting?.kind, "pull", "the periodic pull is still outstanding");
  assert.equal(rig.sent.filter((r) => r.kind === "pull").length, 2, "nothing more is sent yet");
  timed.run(60_000);
  const pulls = rig.sent.filter((r) => r.kind === "pull");
  assert.equal(pulls.length, 3, "the hint's pull followed the answered one");
  assert.ok(timed.appliedAt !== null, "the change was applied");
  assert.ok(timed.appliedAt <= BOUND_MS, `applied at ${timed.appliedAt} ms`);
});

test("FR-122: the hinted pull goes before a queued push, and the push waits for it", () => {
  const timed = idleDevice();
  const rig = timed.rig;
  // A local save recorded while the hint is on its way: both a pull and a push are due.
  rig.vault.userSave("notes/b.md" as never, new TextEncoder().encode("b"));
  rig.vault.settle();
  const events = rig.vault.takeEvents();
  timed.at(LATENCY_MS, () => ({ kind: "hint", hint }));
  for (const event of events) timed.at(LATENCY_MS, () => ({ kind: "vault-event", event }));
  timed.run(60_000);
  const kinds = rig.sent.slice(1).map((r) => r.kind);
  assert.deepEqual(kinds.slice(0, 2), ["pull", "push"], "the pull is sent first");
  assert.ok(
    timed.appliedAt !== null && timed.appliedAt <= BOUND_MS,
    `applied at ${timed.appliedAt} ms`,
  );
});
