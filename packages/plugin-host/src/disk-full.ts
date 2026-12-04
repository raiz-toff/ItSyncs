/**
 * A full device disk. The store and the vault can both run out of room, and neither port has a
 * result for it, so it reaches the driver as a thrown error. The driver then ends the run, as for a
 * crash, and waits here until there may be room again. Only then is the machine started, from the
 * durable store, so nothing in memory outlives the failure and nothing is half done.
 */
import type { ObsidianAssumptions } from "./assumptions.js";
import type { HostClock } from "./ports.js";

/** What had no room: the plugin's own store, or the folder of the vault. */
export type FullSource = "store" | "vault";

/** What the host shows while sync is paused because the device is full. */
export interface DiskFull {
  /** At least one. Both can be full at once. */
  readonly sources: readonly FullSource[];
  /** Wall-clock time of the first refusal. */
  readonly sinceMs: number;
  /** The size of the largest file that did not fit, or null when it is not known. */
  readonly neededBytes: number | null;
  /** The machine runs again to find out whether there is room. Nothing is proven yet. */
  readonly trying: boolean;
}

/** A change of the vault had no room. What it had begun was taken back, or a start takes it back. */
export class VaultFullError extends Error {
  override readonly name = "VaultFullError";
  /** The size of the content that did not fit, or null when it is not known. */
  readonly bytes: number | null;

  constructor(bytes: number | null = null) {
    super("the vault's disk is full");
    this.bytes = bytes;
  }
}

function field(error: unknown, name: "code" | "name" | "message" | "failure"): string {
  if (typeof error !== "object" || error === null) return "";
  const value = (error as Record<string, unknown>)[name];
  return typeof value === "string" ? value : "";
}

/** Whether an error of the platform says that its disk has no room. */
export function saysFull(
  error: unknown,
  assumptions: Pick<ObsidianAssumptions, "fullDiskCodes" | "fullDiskTexts">,
): boolean {
  if (error instanceof VaultFullError) return true;
  const code = field(error, "code");
  if (assumptions.fullDiskCodes.includes(code)) return true;
  // A code of the system that is not one of these says that it is something else.
  if (/^E[A-Z]+$/.test(code)) return false;
  if (field(error, "name") === "QuotaExceededError") return true;
  // A message may quote the file's name, which can hold any words.
  const message = field(error, "message").toLowerCase().replace(/".*"/gs, "").replace(/'.*'/gs, "");
  return assumptions.fullDiskTexts.some((text) => message.includes(text));
}

/** What an error of an effect says is full. The store's own typed error is known by its `failure`. */
export function fullSource(error: unknown): FullSource | null {
  if (error instanceof VaultFullError) return "vault";
  return field(error, "failure") === "full" ? "store" : null;
}

/** The first wait, which doubles up to the last. A try can download a file again, so it is rare. */
export const FIRST_FULL_WAIT_MS = 60_000;
export const LAST_FULL_WAIT_MS = 1_800_000;
/** How often the free space is asked for during a wait, where it can be. Nothing is written. */
export const FULL_LOOK_MS = 30_000;
/** How long an answer about the free space is waited for. */
const FULL_ANSWER_MS = 5_000;
/** So much more room than when it was full is worth a try before the wait is over. */
export const FULL_GROWN_BYTES = 1024 * 1024;
/** So long without a refusal ends the growing wait. */
export const FULL_CALM_MS = 600_000;

export interface FullRefusal {
  readonly source: FullSource;
  /** The kind of the effect that was refused. */
  readonly effect: string;
  /** The size of what did not fit, where it is known. */
  readonly bytes: number | null;
}

export interface FullPauseOptions {
  readonly clock: HostClock;
  /** Free bytes, or null when they are not known. A guess: the longest wait ends without it. */
  readonly freeSpace?: () => PromiseLike<number | null> | number | null;
  /** Starts the machine again. */
  readonly resume: () => void;
  readonly changed: (full: DiskFull | null) => void;
}

/** The pause of a full device. It holds at most one timer, and none while the app is hidden. */
export class FullPause {
  readonly #options: FullPauseOptions;
  readonly #refusals = new Map<FullSource, FullRefusal>();
  #phase: "none" | "waiting" | "trying" = "none";
  #sinceMs = 0;
  #wait = 0;
  #dueAt = 0;
  #refusedAt = 0;
  #resumedAt = Number.NEGATIVE_INFINITY;
  /** The least free space seen since the refusal. */
  #free: number | null = null;
  #hidden = false;
  #timer: unknown = null;
  /** Counts the waits and looks, so an answer about the free space that comes late is dropped. */
  #turn = 0;

  constructor(options: FullPauseOptions) {
    this.#options = options;
  }

  /** No machine runs, and room is waited for. */
  get waiting(): boolean {
    return this.#phase === "waiting";
  }

  /** What to show, or null when the device is not known to be full. */
  get view(): DiskFull | null {
    if (this.#refusals.size === 0) return null;
    const needed = Math.max(...[...this.#refusals.values()].map(({ bytes }) => bytes ?? 0));
    return {
      sources: [...this.#refusals.keys()].sort(),
      sinceMs: this.#sinceMs,
      neededBytes: needed === 0 ? null : needed,
      trying: this.#phase === "trying",
    };
  }

  /** A write found no room, and its run has ended. Returns the wait. */
  refused(refusal: FullRefusal): number {
    const { clock } = this.#options;
    const now = clock.nowMs();
    if (this.#refusals.size === 0) this.#sinceMs = clock.wallMs();
    this.#refusals.set(refusal.source, refusal);
    const calm = now - this.#resumedAt >= FULL_CALM_MS;
    this.#wait =
      this.#wait === 0 || calm ? FIRST_FULL_WAIT_MS : Math.min(this.#wait * 2, LAST_FULL_WAIT_MS);
    this.#phase = "waiting";
    this.#refusedAt = now;
    this.#dueAt = now + this.#wait;
    this.#free = null;
    this.#tell();
    const turn = this.#nextTurn();
    void this.#ask().then((free) => {
      if (turn === this.#turn) this.#free = free;
    });
    this.#sleep();
    return this.#wait;
  }

  /** The user, who may have freed space, asks for a try now. */
  tryNow(): void {
    if (this.#phase === "waiting") this.#go();
  }

  /** The app is hidden on a platform where nothing is done while it is. No timer runs. */
  hide(): void {
    this.#hidden = true;
    this.#nextTurn();
  }

  /** The user is back, perhaps from freeing space. */
  show(): void {
    this.#hidden = false;
    if (this.#phase !== "waiting") return;
    const rested = this.#options.clock.nowMs() - this.#refusedAt >= FIRST_FULL_WAIT_MS;
    if (rested) void this.#look(true);
    else this.#sleep();
  }

  /** An effect of the run that tries succeeded. What was refused before is proven by its like. */
  succeeded(effect: string, bytes: number | null): void {
    let ended = false;
    for (const [source, refusal] of this.#refusals) {
      // An open writes a few bytes, so one that was refused is proven by a commit.
      const opened = source === "store" && refusal.effect === "load-durable";
      if (effect !== (opened ? "device-commit" : refusal.effect)) continue;
      if (effect === "stage-content" && (bytes ?? 0) < (refusal.bytes ?? 0)) continue;
      this.#refusals.delete(source);
      ended = true;
    }
    if (ended) this.#tell();
  }

  /** The machine has nothing left to write. */
  quiet(): void {
    if (this.#refusals.size === 0) return;
    this.#refusals.clear();
    this.#tell();
  }

  /** No machine will be started any more. */
  end(): void {
    this.#nextTurn();
    this.#phase = "none";
    this.#wait = 0;
    this.#resumedAt = Number.NEGATIVE_INFINITY;
    this.quiet();
  }

  #tell(): void {
    if (this.#refusals.size === 0) this.#phase = "none";
    this.#options.changed(this.view);
  }

  #nextTurn(): number {
    this.#clearTimer();
    return ++this.#turn;
  }

  #clearTimer(): void {
    if (this.#timer !== null) this.#options.clock.clearTimer(this.#timer);
    this.#timer = null;
  }

  #sleep(): void {
    this.#clearTimer();
    if (this.#hidden || this.#phase !== "waiting") return;
    const { clock, freeSpace } = this.#options;
    const left = Math.max(0, this.#dueAt - clock.nowMs());
    const delay = freeSpace === undefined ? left : Math.min(left, FULL_LOOK_MS);
    this.#timer = clock.setTimer(() => {
      this.#timer = null;
      void this.#look(false);
    }, delay);
  }

  async #ask(): Promise<number | null> {
    try {
      return (await this.#options.freeSpace?.()) ?? null;
    } catch {
      return null;
    }
  }

  /** Decides whether to try now. `returned` when the user just came back to the app. */
  async #look(returned: boolean): Promise<void> {
    const turn = this.#nextTurn();
    const silent = new Promise<null>((resolve) => {
      this.#timer = this.#options.clock.setTimer(() => resolve(null), FULL_ANSWER_MS);
    });
    const free = await Promise.race([this.#ask(), silent]);
    if (turn !== this.#turn || this.#phase !== "waiting") return;
    const now = this.#options.clock.nowMs();
    const due = now >= this.#dueAt;
    const before = this.#free;
    if (free !== null && (before === null || free < before)) this.#free = free;
    const rested = now - this.#refusedAt >= Math.max(FIRST_FULL_WAIT_MS, this.#wait / 4);
    const grown = free !== null && before !== null && free - before >= FULL_GROWN_BYTES;
    const tooLittle = free !== null && free < (this.#refusals.get("store")?.bytes ?? 0);
    const last = due && this.#wait >= LAST_FULL_WAIT_MS;
    if (last || ((returned || due || (grown && rested)) && !tooLittle)) {
      this.#go();
      return;
    }
    if (due) {
      this.#wait = Math.min(this.#wait * 2, LAST_FULL_WAIT_MS);
      this.#dueAt = now + this.#wait;
    }
    this.#sleep();
  }

  #go(): void {
    this.#nextTurn();
    this.#phase = "trying";
    this.#resumedAt = this.#options.clock.nowMs();
    this.#options.changed(this.view);
    this.#options.resume();
  }
}
