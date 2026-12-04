/**
 * The restore fault types (FR-110, contract section 3): `restore-older-journal`, `rebuild-journal`,
 * `secret-loss` and `restart-gap-collide`. Each changes the server's durable state the way an
 * operator or an outside event would, never the way the server itself writes it.
 *
 * The first three act while the server is down. Each is a source of random server crashes, asked at
 * every crash boundary of the running server like `server-crash`, and drawing exactly one value
 * there to decide. When it acts it draws what it needs, then asks the run, through the `server`
 * hook, to change the durable state at that crash, before the server restarts after a drawn
 * downtime:
 *
 * - `restore-older-journal` puts back the server's state at an older head of its current history,
 *   with the restore evidence left in place, so startup notices, or without it, so only a device's
 *   history check can (SP-157, SP-161, SP-213).
 * - `rebuild-journal` starts the command, so the server holds sync with `rebuild-running` from its
 *   next start, and at a later crash finishes it with a new epoch and suspended tokens (FR-084). The
 *   heal phase finishes a rebuild still running.
 * - `secret-loss` loses the tagging secret, so the server starts with a new one (FR-010).
 *
 * `restart-gap-collide` changes no state by itself. Whenever the server's state is restored, it sets
 * the restored server's next sequence to one the lost history already issued, in place of the drawn
 * restart gap, so the history check must tell two entries at one sequence apart (SP-304, check 4b).
 */
import type { Seq } from "@obsidockd/protocol";
import type { RandomCrash, RandomCrashes } from "../driver.js";
import { type OutboundFate, SERVER_NODE } from "../network.js";
import type { RandomStream } from "../rng.js";
import type { Odds } from "./network-faults.js";
import type { FaultContext, FaultId, FaultRegistration } from "./registry.js";

/** A change to the server's durable state, made while it is down. */
export type ServerStateChange =
  /** The state at this head of the current history comes back, with or without restore evidence. */
  | { readonly kind: "restore-older-journal"; readonly toSeq: Seq; readonly evidence: boolean }
  /** `rebuild-journal` starts, and sync holds with `rebuild-running` (FR-084). */
  | { readonly kind: "begin-rebuild-journal" }
  /** `rebuild-journal` ends with a new epoch and suspended tokens (FR-077, FR-083, FR-084). */
  | { readonly kind: "finish-rebuild-journal" }
  /** The tagging secret is lost, and the server starts with a new one (FR-010). */
  | { readonly kind: "secret-loss" };

/**
 * Chooses the restored server's next sequence. Asked once at each restore, with every sequence the
 * lost history issued that the restored server could lawfully reach after one restart gap, lowest
 * first. Null leaves the drawn restart gap in place.
 */
export interface RestartSequenceSource {
  readonly id: string;
  choose(lost: readonly Seq[]): Seq | null;
}

/** What the restore fault types can see and change of the server's durable state. */
export interface ServerStateHooks {
  /**
   * The heads of the server's current history, below its current head, that its state can be put
   * back to, oldest first.
   */
  olderHeads(): readonly Seq[];
  /** The reason of the durable sync hold, or null when sync is not held. */
  syncHold(): string | null;
  /** True while a `rebuild-journal` runs. */
  rebuildRunning(): boolean;
  /**
   * Makes this change at the server's next crash, which the calling source's `RandomCrash` causes,
   * after the doubles drop what was not flushed and before the server restarts.
   */
  whileDown(change: ServerStateChange): void;
  /** Adds the source that chooses the restored server's next sequence. */
  addRestartSequence(source: RestartSequenceSource): void;
}

/** The hook of a driver with no server state to change: any use is a bug in the caller. */
export const NO_SERVER_STATE: ServerStateHooks = {
  olderHeads: () => noServerState(),
  syncHold: () => noServerState(),
  rebuildRunning: () => noServerState(),
  whileDown: () => noServerState(),
  addRestartSequence: () => noServerState(),
};

function noServerState(): never {
  throw new Error("this driver has no server state for a restore fault to change");
}

export interface ServerStateFaultOptions {
  /** The chance of acting at each crash boundary of the server. Defaults to 1 in 1,000. */
  readonly odds?: Odds;
  /** The shortest time the server stays down. Defaults to 1 ms. */
  readonly minDownMs?: number;
  /** The longest time the server stays down. Defaults to 30,000 ms. */
  readonly maxDownMs?: number;
  /**
   * What happens to messages the server had already sent: always lost, always delivered, or
   * `either`, drawn evenly each time. Defaults to `either`.
   */
  readonly outbound?: OutboundFate | "either";
}

export interface RestoreOlderJournalOptions extends ServerStateFaultOptions {
  /** The chance that the restore evidence is left in place, so startup notices. Defaults to 1 in 2. */
  readonly evidenceOdds?: Odds;
}

const DEFAULT_ODDS: Odds = { numerator: 1, denominator: 1_000 };
const HALF: Odds = { numerator: 1, denominator: 2 };
const DEFAULT_MIN_DOWN_MS = 1;
const DEFAULT_MAX_DOWN_MS = 30_000;
/** The largest restart gap (data-model N5), past which the ledger cannot explain a sequence. */
const MAX_RESTART_GAP = 1n << 33n;

function assertOdds(odds: Odds, name: string): void {
  const { numerator, denominator } = odds;
  if (!Number.isSafeInteger(denominator) || denominator < 1) {
    throw new RangeError(`${name}: the denominator must be a positive whole number`);
  }
  if (!Number.isSafeInteger(numerator) || numerator < 0 || numerator > denominator) {
    throw new RangeError(`${name}: the numerator must be a whole number from 0 to the denominator`);
  }
}

interface Downtime {
  readonly minDownMs: number;
  readonly maxDownMs: number;
  readonly outbound: OutboundFate | "either";
}

function downtime(id: FaultId, options: ServerStateFaultOptions): Downtime {
  const minDownMs = options.minDownMs ?? DEFAULT_MIN_DOWN_MS;
  const maxDownMs = options.maxDownMs ?? DEFAULT_MAX_DOWN_MS;
  const outbound = options.outbound ?? "either";
  if (
    !Number.isSafeInteger(minDownMs) ||
    minDownMs < 1 ||
    !Number.isSafeInteger(maxDownMs) ||
    maxDownMs < minDownMs
  ) {
    throw new RangeError(`${id} downtime must be whole numbers from at least 1, in order`);
  }
  if (outbound !== "drop" && outbound !== "deliver" && outbound !== "either") {
    throw new RangeError(`${id}: outbound must be drop, deliver or either`);
  }
  return { minDownMs, maxDownMs, outbound };
}

function drawCrash(random: RandomStream, down: Downtime): RandomCrash {
  const downMs = random.nextInRange(down.minDownMs, down.maxDownMs);
  const outbound =
    down.outbound === "either" ? (random.chance(1, 2) ? "deliver" : "drop") : down.outbound;
  return { downMs, outbound };
}

/**
 * A source of server crashes that may change the server's state while it is down. At every crash
 * boundary of the running server it draws exactly one value, the chance of acting. When that
 * chance comes up, `change` draws whatever else the change needs, or returns null when the state
 * allows no such change now, and the server stays up.
 */
function serverStateFault(
  id: FaultId,
  options: ServerStateFaultOptions,
  change: (context: FaultContext) => ServerStateChange | null,
): FaultRegistration {
  const odds = options.odds ?? DEFAULT_ODDS;
  assertOdds(odds, id);
  const down = downtime(id, options);
  return {
    id,
    install: (context: FaultContext) => {
      const { crashes, random, server, record } = context;
      const source: RandomCrashes = {
        id,
        decide: (crash) => {
          if (crash.node !== SERVER_NODE) return null;
          if (!random.chance(odds.numerator, odds.denominator)) return null;
          const chosen = change(context);
          if (chosen === null) return null;
          const decided = drawCrash(random, down);
          record(`fault-${chosen.kind}`, [
            ["fault", id],
            ...(chosen.kind === "restore-older-journal"
              ? ([
                  ["to-seq", String(chosen.toSeq)],
                  ["evidence", chosen.evidence],
                ] as const)
              : []),
          ]);
          server.whileDown(chosen);
          return decided;
        },
      };
      crashes.addRandomCrashes(source);
    },
  };
}

/**
 * `restore-older-journal`: the server goes down and comes back from its state at an older head of
 * its current history, drawn evenly, with the restore evidence left in place or not (SP-213). No
 * restore is made while a `rebuild-journal` runs, as an operator would not do both at once.
 */
export function restoreOlderJournalFault(
  options: RestoreOlderJournalOptions = {},
): FaultRegistration {
  const evidenceOdds = options.evidenceOdds ?? HALF;
  assertOdds(evidenceOdds, "restore-older-journal evidence");
  return serverStateFault("restore-older-journal", options, ({ random, server }) => {
    if (server.rebuildRunning()) return null;
    const heads = server.olderHeads();
    if (heads.length === 0) return null;
    const toSeq = heads[random.nextInRange(0, heads.length - 1)] as Seq;
    const evidence = random.chance(evidenceOdds.numerator, evidenceOdds.denominator);
    return { kind: "restore-older-journal", toSeq, evidence };
  });
}

/**
 * `rebuild-journal`: the operator starts the command while the server is down, so it holds sync
 * with `rebuild-running` from its next start, and finishes it at a later crash. It never starts
 * under another hold, because the command refuses to (FR-080, FR-084).
 */
export function rebuildJournalFault(options: ServerStateFaultOptions = {}): FaultRegistration {
  return serverStateFault("rebuild-journal", options, ({ server }) => {
    if (server.rebuildRunning()) return { kind: "finish-rebuild-journal" };
    if (server.syncHold() !== null) return null;
    return { kind: "begin-rebuild-journal" };
  });
}

/** `secret-loss`: the server loses its tagging secret while down and starts with a new one. */
export function secretLossFault(options: ServerStateFaultOptions = {}): FaultRegistration {
  return serverStateFault("secret-loss", options, () => ({ kind: "secret-loss" }));
}

/**
 * `restart-gap-collide`: at every restore of the server's state, the restored server's next
 * sequence becomes one the lost history already issued, drawn evenly, so it issues that sequence
 * again with a different history check (SP-304). It draws one value per restore that lost a
 * sequence it can reach, and nothing otherwise. Only sequences within one largest restart gap
 * (data-model N5) of the restored head are chosen, because those are the ones a real restart gap
 * could reach.
 */
export function restartGapCollideFault(): FaultRegistration {
  return {
    id: "restart-gap-collide",
    install: ({ server, random, record }: FaultContext) => {
      server.addRestartSequence({
        id: "restart-gap-collide",
        choose: (lost) => {
          if (lost.length === 0) {
            record("fault-restart-gap-collide", [["seq", null]]);
            return null;
          }
          const seq = lost[random.nextInRange(0, lost.length - 1)] as Seq;
          record("fault-restart-gap-collide", [["seq", String(seq)]]);
          return seq;
        },
      });
    },
  };
}

/** The sequences of the lost history a restored server at `restoredHead` could issue again. */
export function reachableLostSequences(lost: readonly Seq[], restoredHead: Seq): readonly Seq[] {
  return [...new Set(lost)]
    .filter((seq) => seq > restoredHead && seq <= restoredHead + 1n + MAX_RESTART_GAP)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The restore fault types with their default rates, in registration order. */
export function restoreFaults(): readonly FaultRegistration[] {
  return [
    restoreOlderJournalFault(),
    rebuildJournalFault(),
    secretLossFault(),
    restartGapCollideFault(),
  ];
}
