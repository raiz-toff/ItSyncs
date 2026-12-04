/** Checks while hints do not arrive (T199: FR-057, FR-123). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceEffect, DeviceTimerPurpose } from "#src/effects.js";
import type { DeviceInput } from "#src/machine.js";
import { PULL_INTERVAL_MS } from "#src/settings.js";
import { A_MD, C2, entry, page, pos, Rig, serveContents } from "./harness.js";

const FIVE_MINUTES = 300_000;
const pulls = (rig: Rig): number => rig.sent.filter((r) => r.kind === "pull").length;

interface PendingTimer {
  readonly due: number;
  readonly effect?: number;
}

/**
 * A clock around the rig. Timers fire in machine time, as the kernel's driver fires them, and a new
 * timer of a purpose replaces the one running. Active time stops while the app is suspended. The
 * server answers every pull at once with an empty page at the head, so only the device's own timing
 * decides when it checks.
 */
class Clock {
  now = 0;
  active = 0;
  suspended = false;
  readonly timers = new Map<DeviceTimerPurpose, PendingTimer>();
  /** The active time at which each pull was sent. */
  readonly pullsAt: number[] = [];
  #seen = 0;

  readonly rig: Rig;

  constructor(rig: Rig) {
    this.rig = rig;
  }

  /** Notes the timers and pulls emitted since the last call, and answers each pull. */
  settle(): void {
    for (let guard = 0; guard < 1_000; guard++) {
      const fresh = this.rig.emitted.slice(this.#seen);
      this.#seen = this.rig.emitted.length;
      if (fresh.length === 0) return;
      for (const effect of fresh) this.note(effect);
      if (this.rig.state.awaiting?.kind === "pull") {
        this.rig.input({ kind: "response", response: page(this.rig.counter(), []) });
      }
    }
    throw new Error("the clock never settled");
  }

  note(effect: DeviceEffect): void {
    if (effect.kind === "schedule-timer") {
      this.timers.set(effect.purpose, { due: this.now + effect.delayMs });
    } else if (effect.kind === "send" || effect.kind === "transfer") {
      this.timers.set("reply", { due: this.now + effect.replyTimeoutMs, effect: effect.id });
      if (effect.kind === "send" && effect.request.kind === "pull") this.pullsAt.push(this.active);
    }
  }

  /** Moves machine time to `until`, firing every timer due on the way. */
  advance(until: number): void {
    for (;;) {
      let next: [DeviceTimerPurpose, PendingTimer] | null = null;
      for (const pending of this.timers) {
        if (pending[1].due > until) continue;
        if (next === null || pending[1].due < next[1].due) next = pending;
      }
      if (next === null) break;
      const [purpose, timer] = next;
      this.pass(timer.due);
      this.timers.delete(purpose);
      const input = { kind: "timer", purpose, effect: timer.effect } as DeviceInput;
      this.rig.input(input);
      this.settle();
    }
    this.pass(until);
  }

  pass(to: number): void {
    if (!this.suspended) this.active += to - this.now;
    this.now = to;
  }

  app(state: "suspended" | "resumed" | "returned-to-app"): void {
    this.suspended = state === "suspended";
    this.rig.input({ kind: "app-state", state });
    this.settle();
  }
}

/** The longest stretch of active time with no pull sent, up to `active`. */
function longestGap(pullsAt: readonly number[], active: number): number {
  let gap = 0;
  let previous = 0;
  for (const at of [...pullsAt, active]) {
    gap = Math.max(gap, at - previous);
    previous = at;
  }
  return gap;
}

function booted(): { rig: Rig; clock: Clock } {
  const rig = Rig.synced();
  const clock = new Clock(rig);
  rig.boot();
  clock.settle();
  return { rig, clock };
}

test("FR-123: with no hints, a check starts within 5 minutes of active time, whatever the suspensions", () => {
  const { clock } = booted();
  // Suspensions of many lengths, some longer than the interval, at awkward moments.
  const suspensions = [
    [100_000, 110_000],
    [250_000, 900_000],
    [1_000_000, 1_269_999],
    [1_500_000, 1_500_001],
    [2_000_000, 6_000_000],
    [6_100_000, 6_350_000],
  ] as const;
  for (const [from, to] of suspensions) {
    clock.advance(from);
    clock.app("suspended");
    clock.advance(to);
    clock.app("resumed");
  }
  clock.advance(8_000_000);
  assert.ok(clock.pullsAt.length > 10, `${clock.pullsAt.length} checks`);
  const gap = longestGap(clock.pullsAt, clock.active);
  assert.ok(gap <= PULL_INTERVAL_MS, `the longest stretch without a check was ${gap} ms`);
  assert.ok(PULL_INTERVAL_MS <= FIVE_MINUTES);
});

test("FR-123: suspension stops the count: no check while suspended, and the one due is sent on resume", () => {
  const { rig, clock } = booted();
  clock.advance(200_000);
  clock.app("suspended");
  const before = pulls(rig);
  clock.advance(5_000_000);
  assert.equal(pulls(rig), before, "a timer that fires while suspended sends nothing");
  assert.equal(rig.state.work.pullOnResume, true);
  clock.app("resumed");
  assert.equal(pulls(rig), before + 1, "the check is sent on resume");
  // Only 200,000 ms of active time passed before the suspension, and none counted during it.
  assert.equal(clock.active, 200_000);
  assert.ok(longestGap(clock.pullsAt, clock.active) <= PULL_INTERVAL_MS);
});

test("FR-123: returning to the app starts a check immediately, and a later resume adds none", () => {
  const { rig, clock } = booted();
  clock.app("suspended");
  clock.advance(PULL_INTERVAL_MS + 1);
  const before = pulls(rig);
  clock.app("returned-to-app");
  assert.equal(pulls(rig), before + 1, "a check at once, with no timer in between");
  clock.app("resumed");
  assert.equal(pulls(rig), before + 1, "the pull the timer left due was covered by that check");
  // Returning to the app with nothing due still starts a check (FR-057).
  clock.app("returned-to-app");
  assert.equal(pulls(rig), before + 2);
});

test("FR-123: each continuation is sent as soon as the previous page is processed, and the check delivers the change", () => {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R103", C2]]));
  rig.boot();
  const responses = [
    () => page(rig.counter(), [], { end: pos(101), head: pos(103), more: true }),
    () => page(rig.counter(), [], { start: pos(101), end: pos(102), head: pos(103), more: true }),
    () =>
      page(rig.counter(), [entry({ seq: 103, content: C2 })], {
        start: pos(102),
        end: pos(103),
        head: pos(103),
      }),
  ];
  const kindsAfter: string[][] = [];
  for (const response of responses) {
    const from = rig.emitted.length;
    rig.input({ kind: "response", response: response() });
    kindsAfter.push(rig.emitted.slice(from).map((e) => e.kind));
  }
  assert.equal(pulls(rig), 3, "the check is the start pull and its two continuations");
  for (const kinds of kindsAfter.slice(0, 2)) {
    const send = kinds.indexOf("send");
    assert.ok(send >= 0, "the continuation is sent with no timer or input in between");
    assert.ok(
      kinds.slice(0, send).every((kind) => kind === "device-commit"),
      `only the page's own commits come first: ${kinds.slice(0, send).join(", ")}`,
    );
  }
  assert.ok(!kindsAfter[2]?.includes("send"), "no pull after a page that states none remain");
  assert.equal(rig.read(A_MD), C2, "the check delivers the change");
  const sync = rig.snapshot().state;
  assert.equal(sync.cursor?.seq, 103n);
  assert.deepEqual(sync.lastPull, { atHead: true, epoch: sync.epoch?.epoch });
});

test("FR-123, FR-145: a check timer during suspension leaves an outstanding request's reply timer alone", () => {
  const rig = Rig.synced();
  rig.boot();
  const awaiting = rig.state.awaiting;
  const reply = rig.state.reply;
  assert.ok(awaiting !== null && reply.guards !== null);
  rig.input({ kind: "app-state", state: "suspended" });
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  assert.deepEqual(rig.state.awaiting, awaiting, "the request stays outstanding");
  assert.deepEqual(rig.state.reply, reply, "its reply timer still guards it");
  assert.equal(pulls(rig), 1);
  // The reply timer still expires as FR-145 says: the request is treated as lost.
  rig.input({ kind: "timer", purpose: "reply", effect: reply.guards.effect } as DeviceInput);
  assert.equal(rig.state.awaiting, null);
  assert.equal(rig.state.work.offline, true);
  assert.equal(rig.state.work.pullDue, true, "the lost pull is due again");
});
