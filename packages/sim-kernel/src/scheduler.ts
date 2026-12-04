/**
 * The discrete-event scheduler (rules K2 and K3). It is synchronous: nothing here yields to the
 * host's event loop. Events run in order of virtual time, then insertion counter, and there is no
 * other tie-break.
 */

export interface ScheduledEvent<T> {
  /** The insertion counter. It is unique within a scheduler and also identifies the event. */
  readonly id: number;
  readonly time: number;
  readonly payload: T;
}

export interface RunOptions {
  /** Stop after this many events. Without it the run continues until no event is pending. */
  maxSteps?: number;
}

export interface RunOutcome {
  steps: number;
  stopped: "idle" | "max-steps";
}

/** Thrown when an event handler returns a promise or another thenable (rule K2). */
export class AsyncHandlerError extends Error {
  override readonly name = "AsyncHandlerError";

  constructor() {
    super("an event handler returned a thenable, but the scheduler never awaits");
  }
}

function assertVirtualTime(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

function isBefore<T>(a: ScheduledEvent<T>, b: ScheduledEvent<T>): boolean {
  return a.time !== b.time ? a.time < b.time : a.id < b.id;
}

export class Scheduler<T> {
  private readonly heap: ScheduledEvent<T>[] = [];
  private readonly live = new Set<number>();
  private readonly cancelled = new Set<number>();
  private clock = 0;
  private counter = 0;
  private running = false;

  /** The current virtual time. */
  get now(): number {
    return this.clock;
  }

  /** How many events are still due to run. */
  get pending(): number {
    return this.live.size;
  }

  /** Schedules `payload` after `delay` units of virtual time, and returns the event's ID. */
  schedule(delay: number, payload: T): number {
    assertVirtualTime(delay, "delay");
    return this.scheduleAt(this.clock + delay, payload);
  }

  /** Schedules `payload` at an absolute virtual time that is not in the past. */
  scheduleAt(time: number, payload: T): number {
    assertVirtualTime(time, "time");
    if (time < this.clock) throw new RangeError("an event cannot be scheduled in the past");
    const id = this.counter++;
    this.live.add(id);
    this.push({ id, time, payload });
    return id;
  }

  /** Cancels a pending event. Returns false when it already ran, was cancelled or never existed. */
  cancel(id: number): boolean {
    if (!this.live.delete(id)) return false;
    this.cancelled.add(id);
    return true;
  }

  /** The next event to run, without running it. */
  peek(): ScheduledEvent<T> | undefined {
    this.dropCancelled();
    return this.heap[0];
  }

  /** Removes the next event and advances virtual time to it. */
  next(): ScheduledEvent<T> | undefined {
    if (this.running) throw new Error("next() cannot be called while run() is active");
    return this.take();
  }

  /** Runs events synchronously until none is pending or `maxSteps` is reached. */
  run(handler: (event: ScheduledEvent<T>) => void, options: RunOptions = {}): RunOutcome {
    if (this.running) throw new Error("run() cannot be called while run() is active");
    const maxSteps = options.maxSteps ?? Number.POSITIVE_INFINITY;
    if (maxSteps !== Number.POSITIVE_INFINITY) assertVirtualTime(maxSteps, "maxSteps");
    this.running = true;
    try {
      let steps = 0;
      while (steps < maxSteps) {
        const event = this.take();
        if (event === undefined) return { steps, stopped: "idle" };
        rejectThenable(handler(event));
        steps++;
      }
      return { steps, stopped: this.peek() === undefined ? "idle" : "max-steps" };
    } finally {
      this.running = false;
    }
  }

  private take(): ScheduledEvent<T> | undefined {
    this.dropCancelled();
    const event = this.pop();
    if (event !== undefined) {
      this.live.delete(event.id);
      this.clock = event.time;
    }
    return event;
  }

  private dropCancelled(): void {
    let head = this.heap[0];
    while (head !== undefined && this.cancelled.delete(head.id)) {
      this.pop();
      head = this.heap[0];
    }
  }

  private push(event: ScheduledEvent<T>): void {
    const heap = this.heap;
    let index = heap.length;
    heap.push(event);
    while (index > 0) {
      const parent = (index - 1) >> 1;
      const above = heap[parent] as ScheduledEvent<T>;
      if (!isBefore(event, above)) break;
      heap[index] = above;
      index = parent;
    }
    heap[index] = event;
  }

  private pop(): ScheduledEvent<T> | undefined {
    const heap = this.heap;
    const first = heap[0];
    const last = heap.pop();
    if (first === undefined || last === undefined || heap.length === 0) return first;
    const size = heap.length;
    let index = 0;
    for (;;) {
      const left = 2 * index + 1;
      if (left >= size) break;
      const right = left + 1;
      let child = left;
      if (
        right < size &&
        isBefore(heap[right] as ScheduledEvent<T>, heap[left] as ScheduledEvent<T>)
      ) {
        child = right;
      }
      const below = heap[child] as ScheduledEvent<T>;
      if (!isBefore(below, last)) break;
      heap[index] = below;
      index = child;
    }
    heap[index] = last;
    return first;
  }
}

function rejectThenable(result: unknown): void {
  if (result === null || (typeof result !== "object" && typeof result !== "function")) return;
  const then = (result as { then?: unknown }).then;
  if (typeof then !== "function") return;
  // The run has failed either way, so a rejection must not surface later as an unhandled one.
  then.call(result, undefined, () => {});
  throw new AsyncHandlerError();
}
