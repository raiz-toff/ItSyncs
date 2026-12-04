import type { HostClock } from "../ports.js";

interface Timer {
  readonly id: number;
  readonly dueMs: number;
  readonly run: () => void;
}

/**
 * A clock that moves only when a test moves it. `idle` waits until every promise that can settle
 * has settled. The caller passes it in, because only the test's runtime can tell.
 */
export class FakeClock implements HostClock {
  readonly #idle: () => Promise<void>;
  #now: number;
  #wallOffset = 1_700_000_000_000;
  #next = 1;
  #timers: Timer[] = [];
  /** While true, time passes and no timer runs, as in a suspended app. */
  #frozen = false;

  constructor(idle: () => Promise<void>, startMs = 0) {
    this.#idle = idle;
    this.#now = startMs;
  }

  nowMs(): number {
    return this.#now;
  }

  wallMs(): number {
    return this.#now + this.#wallOffset;
  }

  /** Moves the wall clock and leaves the monotonic one alone. */
  skewWall(ms: number): void {
    this.#wallOffset += ms;
  }

  setTimer(run: () => void, delayMs: number): unknown {
    const timer = { id: this.#next++, dueMs: this.#now + Math.max(0, delayMs), run };
    this.#timers.push(timer);
    return timer;
  }

  clearTimer(handle: unknown): void {
    this.#timers = this.#timers.filter((timer) => timer !== handle);
  }

  get pending(): number {
    return this.#timers.length;
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.setTimer(resolve, ms);
    });
  }

  /** Lets everything that needs no more time finish. */
  async settle(): Promise<void> {
    await this.run(0);
  }

  /** Runs for `ms` of time, timers included. */
  async run(ms: number): Promise<void> {
    const until = this.#now + ms;
    for (;;) {
      await this.#idle();
      const due = this.#due(until);
      if (due === null) break;
      this.#now = Math.max(this.#now, due.dueMs);
      this.clearTimer(due);
      due.run();
    }
    this.#now = until;
  }

  /** The app is suspended for `ms`: time passes and nothing runs until it returns. */
  async suspend(ms: number): Promise<void> {
    await this.#idle();
    this.#frozen = true;
    this.#now += ms;
    this.#frozen = false;
    await this.settle();
  }

  #due(until: number): Timer | null {
    if (this.#frozen) return null;
    let first: Timer | null = null;
    for (const timer of this.#timers) {
      if (timer.dueMs > until) continue;
      if (first === null || timer.dueMs < first.dueMs) first = timer;
      else if (timer.dueMs === first.dueMs && timer.id < first.id) first = timer;
    }
    return first;
  }
}
