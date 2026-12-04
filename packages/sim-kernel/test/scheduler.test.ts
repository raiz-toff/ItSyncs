import assert from "node:assert/strict";
import { test } from "node:test";
import { withAmbientGuard } from "#src/ambient-guard.js";
import { RandomStreams } from "#src/rng.js";
import { AsyncHandlerError, type ScheduledEvent, Scheduler } from "#src/scheduler.js";

function drain<T>(scheduler: Scheduler<T>): ScheduledEvent<T>[] {
  const out: ScheduledEvent<T>[] = [];
  scheduler.run((event) => {
    out.push(event);
  });
  return out;
}

test("K3: events run in order of virtual time", () => {
  const scheduler = new Scheduler<string>();
  scheduler.schedule(30, "c");
  scheduler.schedule(10, "a");
  scheduler.schedule(20, "b");
  assert.deepEqual(
    drain(scheduler).map((event) => [event.time, event.payload]),
    [
      [10, "a"],
      [20, "b"],
      [30, "c"],
    ],
  );
  assert.equal(scheduler.now, 30);
});

test("K3: events at the same time run in insertion order", () => {
  const scheduler = new Scheduler<number>();
  const expected = Array.from({ length: 200 }, (_, index) => index);
  for (const value of expected) scheduler.schedule(5, value);
  assert.deepEqual(
    drain(scheduler).map((event) => event.payload),
    expected,
  );
});

test("K3: an event added at the current time runs after those already due then", () => {
  const scheduler = new Scheduler<string>();
  const order: string[] = [];
  scheduler.schedule(5, "first");
  scheduler.schedule(5, "second");
  scheduler.run((event) => {
    order.push(event.payload);
    if (event.payload === "first") scheduler.schedule(0, "added");
  });
  assert.deepEqual(order, ["first", "second", "added"]);
});

test("K3: the heap agrees with a stable sort over a long random schedule", () => {
  const stream = new RandomStreams(20240229).register("scheduler");
  const scheduler = new Scheduler<number>();
  const model: { time: number; id: number }[] = [];
  const cancelled = new Set<number>();
  for (let index = 0; index < 5000; index++) {
    // A narrow range of times forces many ties.
    const time = stream.nextBelow(64);
    model.push({ time, id: scheduler.scheduleAt(time, index) });
    if (stream.chance(1, 8)) {
      const victim = model[stream.nextBelow(model.length)] as { id: number };
      if (scheduler.cancel(victim.id)) cancelled.add(victim.id);
    }
  }
  const expected = model
    .filter((event) => !cancelled.has(event.id))
    .sort((a, b) => a.time - b.time || a.id - b.id)
    .map((event) => event.id);
  assert.equal(scheduler.pending, expected.length);
  assert.deepEqual(
    drain(scheduler).map((event) => event.id),
    expected,
  );
});

test("the same schedule always produces the same order", () => {
  const runOnce = (): number[] => {
    const stream = new RandomStreams(7).register("scheduler");
    const scheduler = new Scheduler<number>();
    for (let index = 0; index < 500; index++) scheduler.schedule(stream.nextBelow(16), index);
    return drain(scheduler).map((event) => event.payload);
  };
  assert.deepEqual(runOnce(), runOnce());
});

test("K2: a run finishes without yielding to the microtask queue", async () => {
  const scheduler = new Scheduler<number>();
  let microtaskRan = false;
  let handled = 0;
  void Promise.resolve().then(() => {
    microtaskRan = true;
  });
  scheduler.schedule(1, 0);
  scheduler.run((event) => {
    handled++;
    if (event.payload < 999) scheduler.schedule(1, event.payload + 1);
  });
  assert.equal(handled, 1000);
  assert.equal(microtaskRan, false);
  await Promise.resolve();
  assert.equal(microtaskRan, true);
});

test("K2 and K5: a run works with every ambient source forbidden", () => {
  const order = withAmbientGuard(() => {
    const scheduler = new Scheduler<string>();
    scheduler.schedule(2, "b");
    scheduler.schedule(1, "a");
    return drain(scheduler).map((event) => event.payload);
  });
  assert.deepEqual(order, ["a", "b"]);
});

test("K2: a handler that returns a promise fails the run", () => {
  const scheduler = new Scheduler<string>();
  scheduler.schedule(1, "a");
  assert.throws(() => scheduler.run(async () => {}), AsyncHandlerError);
});

test("K2: a rejected promise from a handler is not left unhandled", async () => {
  const scheduler = new Scheduler<string>();
  scheduler.schedule(1, "a");
  assert.throws(
    () => scheduler.run(() => Promise.reject(new Error("late")) as never),
    AsyncHandlerError,
  );
  // An unhandled rejection would fail this test file once the queue has drained.
  await new Promise((resolve) => setImmediate(resolve));
});

test("a handler that throws leaves the scheduler usable", () => {
  const scheduler = new Scheduler<string>();
  scheduler.schedule(1, "a");
  scheduler.schedule(2, "b");
  assert.throws(() => {
    scheduler.run(() => {
      throw new Error("boom");
    });
  }, /boom/);
  assert.deepEqual(
    drain(scheduler).map((event) => event.payload),
    ["b"],
  );
});

test("run stops at maxSteps and can continue", () => {
  const scheduler = new Scheduler<number>();
  for (const value of [0, 1, 2]) scheduler.schedule(value, value);
  assert.deepEqual(
    scheduler.run(() => {}, { maxSteps: 2 }),
    { steps: 2, stopped: "max-steps" },
  );
  assert.equal(scheduler.pending, 1);
  assert.deepEqual(
    scheduler.run(() => {}, { maxSteps: 1 }),
    { steps: 1, stopped: "idle" },
  );
  assert.deepEqual(
    scheduler.run(() => {}),
    { steps: 0, stopped: "idle" },
  );
});

test("a scheduler cannot be re-entered while it runs", () => {
  const scheduler = new Scheduler<string>();
  scheduler.schedule(1, "a");
  scheduler.run(() => {
    assert.throws(() => scheduler.run(() => {}), /already|active/);
    assert.throws(() => scheduler.next(), /active/);
  });
});

test("cancel removes only a pending event", () => {
  const scheduler = new Scheduler<string>();
  const first = scheduler.schedule(1, "a");
  const second = scheduler.schedule(2, "b");
  assert.equal(scheduler.cancel(first), true);
  assert.equal(scheduler.cancel(first), false);
  assert.equal(scheduler.cancel(99), false);
  assert.equal(scheduler.pending, 1);
  assert.equal(scheduler.peek()?.id, second);
  assert.equal(scheduler.next()?.payload, "b");
  assert.equal(scheduler.cancel(second), false);
  assert.equal(scheduler.next(), undefined);
  assert.equal(scheduler.pending, 0);
});

test("a cancelled event does not advance virtual time", () => {
  const scheduler = new Scheduler<string>();
  scheduler.cancel(scheduler.schedule(100, "gone"));
  assert.equal(scheduler.next(), undefined);
  assert.equal(scheduler.now, 0);
});

test("peek does not advance virtual time", () => {
  const scheduler = new Scheduler<string>();
  scheduler.schedule(9, "a");
  assert.equal(scheduler.peek()?.time, 9);
  assert.equal(scheduler.now, 0);
});

test("times must be non-negative safe integers and never in the past", () => {
  const scheduler = new Scheduler<string>();
  for (const delay of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => scheduler.schedule(delay, "x"), RangeError);
  }
  scheduler.schedule(10, "a");
  scheduler.next();
  assert.throws(() => scheduler.scheduleAt(9, "x"), /past/);
  assert.throws(() => scheduler.schedule(Number.MAX_SAFE_INTEGER, "x"), RangeError);
});
