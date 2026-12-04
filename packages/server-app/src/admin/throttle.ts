/**
 * Slows down guessing of the admin's password, for each address and for the account.
 *
 * A try is counted before the password is checked, so tries sent at once gain nothing. After a few
 * wrong ones an address waits longer each time. All addresses together have a limit too, or a caller
 * with many of them would gain by each. That limit would let a stranger keep the owner out, so an
 * address from which the owner signed in lately does not count against it.
 */
import { RateLimiter } from "../http/limits.js";

/** Wrong tries of one address before it waits. */
export const FREE_TRIES = 5;
export const LONGEST_WAIT_MS = 15 * 60 * 1000;
export const ACCOUNT_PER_MINUTE = 20;
const ADDRESSES_KEPT = 10_000;
const KNOWN_KEPT = 50;

interface Tries {
  wrong: number;
  untilMs: number;
}

export class LoginThrottle {
  readonly #nowMs: () => number;
  readonly #account: RateLimiter;
  readonly #tries = new Map<string, Tries>();
  readonly #known = new Set<string>();

  constructor(nowMs: () => number) {
    this.#nowMs = nowMs;
    this.#account = new RateLimiter(ACCOUNT_PER_MINUTE, nowMs);
  }

  /** Counts a try. The seconds to wait, or 0 when it may be made. */
  take(address: string): number {
    const now = this.#nowMs();
    const tries = this.#of(address, now);
    if (tries.untilMs > now) return Math.ceil((tries.untilMs - now) / 1000);
    if (!this.#known.has(address) && !this.#account.take("account")) return 60;
    tries.wrong++;
    if (tries.wrong >= FREE_TRIES) {
      const wait = 2 ** Math.min(tries.wrong - FREE_TRIES, 10) * 5_000;
      tries.untilMs = now + Math.min(wait, LONGEST_WAIT_MS);
    }
    return 0;
  }

  /** The try was no guess: it was never checked. */
  giveBack(address: string): void {
    const tries = this.#tries.get(address);
    if (tries === undefined) return;
    tries.wrong = Math.max(0, tries.wrong - 1);
    tries.untilMs = 0;
    if (!this.#known.has(address)) this.#account.refund("account");
  }

  /** The password was right. */
  succeeded(address: string): void {
    this.#tries.delete(address);
    this.#known.delete(address);
    this.#known.add(address);
    for (const oldest of this.#known) {
      if (this.#known.size <= KNOWN_KEPT) break;
      this.#known.delete(oldest);
    }
  }

  #of(address: string, now: number): Tries {
    let name = address;
    if (!this.#tries.has(name) && this.#tries.size >= ADDRESSES_KEPT) {
      for (const [key, tries] of this.#tries) {
        if (now - tries.untilMs > LONGEST_WAIT_MS) this.#tries.delete(key);
      }
      // Past the bound all others share one.
      if (this.#tries.size >= ADDRESSES_KEPT) name = "";
    }
    const tries = this.#tries.get(name) ?? { wrong: 0, untilMs: 0 };
    // Quiet for a long time after its last wait, so it begins anew.
    if (tries.untilMs !== 0 && now - tries.untilMs > 4 * LONGEST_WAIT_MS) tries.wrong = 0;
    this.#tries.set(name, tries);
    return tries;
  }
}
