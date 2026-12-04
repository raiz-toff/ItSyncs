/**
 * The machine's timers (section 5.1 of the plan).
 *
 * `retry` and `reply` are plain timers. `periodic-pull` counts active time only: a heartbeat adds
 * what passed since the last beat, and a gap longer than `GAP_MS` means the app was suspended.
 * How timers behave in the background is unknown (X7-A), and the heartbeat is built so that the
 * answer does not matter for correctness.
 */
import type { DeviceTimerPurpose } from "@obsidockd/device-core";
import type { HostClock } from "./ports.js";

export const BEAT_MS = 5_000;
/** A beat this late means the app did not run in between. */
export const GAP_MS = 10_000;

export interface TimerHooks {
  fire(purpose: DeviceTimerPurpose, effect: number | undefined): void;
  /** A beat came so late that the app must have been suspended for about this long. */
  gap(ms: number): void;
}

export class MachineTimers {
  readonly #clock: HostClock;
  readonly #hooks: TimerHooks;
  readonly #plain = new Map<DeviceTimerPurpose, unknown>();
  #beat: unknown = null;
  #beatDue: unknown = null;
  #lastBeat = 0;
  /** Active time left until the periodic pull. Null when none was asked for. */
  #pullLeft: number | null = null;
  #suspended = false;

  constructor(clock: HostClock, hooks: TimerHooks) {
    this.#clock = clock;
    this.#hooks = hooks;
  }

  /** True while a `retry` or `reply` timer runs: the machine waits for it and then goes on. */
  get waiting(): boolean {
    return this.#plain.size > 0;
  }

  start(): void {
    this.clear();
    this.#suspended = false;
    this.#lastBeat = this.#clock.nowMs();
    this.#scheduleBeat();
  }

  clear(): void {
    for (const handle of this.#plain.values()) this.#clock.clearTimer(handle);
    this.#plain.clear();
    if (this.#beat !== null) this.#clock.clearTimer(this.#beat);
    if (this.#beatDue !== null) this.#clock.clearTimer(this.#beatDue);
    this.#beat = null;
    this.#beatDue = null;
    this.#pullLeft = null;
  }

  /** A timer asked for again replaces the one still running for that purpose. */
  schedule(purpose: DeviceTimerPurpose, delayMs: number, effect?: number): void {
    if (purpose === "periodic-pull") {
      this.#count();
      this.#pullLeft = delayMs;
      this.#scheduleBeat();
      return;
    }
    const running = this.#plain.get(purpose);
    if (running !== undefined) this.#clock.clearTimer(running);
    const handle = this.#clock.setTimer(() => {
      this.#plain.delete(purpose);
      this.#hooks.fire(purpose, effect);
    }, delayMs);
    this.#plain.set(purpose, handle);
  }

  /** The operating system suspended the app: active time stops (SP-328). */
  suspend(): void {
    if (this.#suspended) return;
    this.#count();
    this.#suspended = true;
  }

  resume(): void {
    if (!this.#suspended) return;
    this.#suspended = false;
    this.#lastBeat = this.#clock.nowMs();
    this.#scheduleBeat();
  }

  /** Counts the time since the last beat, never more than a gap's worth. Returns the real time. */
  #count(): number {
    const now = this.#clock.nowMs();
    const passed = Math.max(0, now - this.#lastBeat);
    this.#lastBeat = now;
    if (!this.#suspended && this.#pullLeft !== null) this.#pullLeft -= Math.min(passed, GAP_MS);
    return passed;
  }

  #scheduleBeat(): void {
    if (this.#beat !== null) this.#clock.clearTimer(this.#beat);
    const left = this.#pullLeft;
    const delay = left === null ? BEAT_MS : Math.max(0, Math.min(BEAT_MS, left));
    this.#beat = this.#clock.setTimer(() => {
      this.#beat = null;
      this.#onBeat();
    }, delay);
  }

  #onBeat(): void {
    const passed = this.#count();
    if (passed > GAP_MS && !this.#suspended) this.#hooks.gap(passed);
    if (this.#pullLeft !== null && this.#pullLeft <= 0 && !this.#suspended) {
      this.#pullLeft = null;
      this.#hooks.fire("periodic-pull", undefined);
    }
    if (this.#beat === null) this.#scheduleBeat();
  }
}
