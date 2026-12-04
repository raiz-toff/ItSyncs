/**
 * The signature moment: the two bands of the mark close once, when work that waited has all been
 * settled. It says nothing that the words and the icon do not say, and can be turned off.
 *
 * It comes only on the way from waiting work to "Synced". A check that found nothing to do is no work,
 * and a save of one of several changes is not the end of them.
 */
import type { DeviceFacts } from "./facts.js";

/** The shortest time between two of them. */
export const CLOSING_EVERY_MS = 5000;

export interface ClosingWorld {
  readonly nowMs: number;
  /** A key was pressed in a note a moment ago. */
  readonly typing: boolean;
  readonly lessMotion: boolean;
}

export interface Closing {
  /** The bands move. */
  readonly moves: boolean;
  /** A short tap on a phone. */
  readonly taps: boolean;
}

export const NO_CLOSING: Closing = { moves: false, taps: false };

/** Something waits: to be sent, to arrive, to be checked, or for the person. */
export function workWaits(facts: DeviceFacts): boolean {
  if (!facts.connected || facts.status === null) return false;
  const { queueLength, blockedCount, heldCount, missingCount } = facts.status.detail;
  return (
    queueLength + blockedCount + heldCount + missingCount > 0 ||
    facts.host.transfer !== null ||
    facts.host.fullCheck !== null
  );
}

/** Truly synced: the core says so, and nothing waits. */
export function allSettled(facts: DeviceFacts): boolean {
  return facts.connected && facts.status?.state === "synced" && !workWaits(facts);
}

/** Sees each new state, and says when the moment has come. */
export class ClosingMoment {
  #waited = false;
  #last = Number.NEGATIVE_INFINITY;

  see(facts: DeviceFacts, world: ClosingWorld): Closing {
    if (!allSettled(facts)) {
      this.#waited = this.#waited || workWaits(facts);
      return NO_CLOSING;
    }
    if (!this.#waited) return NO_CLOSING;
    // Whatever keeps it from showing, the work has ended: it does not come later.
    this.#waited = false;
    if (!facts.host.closingAnimation || world.typing || world.lessMotion) return NO_CLOSING;
    if (world.nowMs - this.#last < CLOSING_EVERY_MS) return NO_CLOSING;
    this.#last = world.nowMs;
    return { moves: true, taps: facts.host.platform === "mobile" };
  }
}
