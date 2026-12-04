/**
 * Sequence assignment (FR-007, FR-115, data-model rules N5 and N6).
 *
 * Sequences are `bigint` throughout (rule N3). A sequence is assigned only from `Vault.nextSeq`,
 * and a new sequence is always above `Vault.head`, so sequences strictly increase within an epoch.
 */
import { INT63_MAX, type Seq, toSeq } from "@obsidockd/protocol";
import type { Vault } from "../ports/index.js";

/** The smallest restart gap, 2^32 (FR-115). */
export const GAP_MIN = 1n << 32n;
/** The largest restart gap, 2^33 (FR-115). */
export const GAP_MAX = 1n << 33n;

const GAP_VALUES = GAP_MAX - GAP_MIN + 1n;
const TWO_64 = 1n << 64n;
/** The largest multiple of `GAP_VALUES` that fits in 64 bits. A draw at or above it is rejected. */
const ACCEPT_BELOW = TWO_64 - (TWO_64 % GAP_VALUES);

/**
 * How many 64-bit draws rejection sampling may make. A fair source is rejected with probability
 * below 2^-63 per draw, so the bound is reached only by a broken source. The gap then takes its
 * smallest value, which keeps the step total (rule M7). The gap is a secondary measure, and no
 * safety property depends on it (rule N5).
 */
export const MAX_GAP_DRAWS = 64;

function u64(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = 0; i < 8; i++) value = (value << 8n) | BigInt(bytes[i] ?? 0);
  return value;
}

/**
 * Rule N5: a gap drawn uniformly from 2^32 to 2^33 inclusive, by rejection sampling over 64 random
 * bits, with `bigint` arithmetic throughout.
 */
export function drawRestartGap(random: (bytes: number) => Uint8Array): bigint {
  for (let draw = 0; draw < MAX_GAP_DRAWS; draw++) {
    const value = u64(random(8));
    if (value < ACCEPT_BELOW) return GAP_MIN + (value % GAP_VALUES);
  }
  return GAP_MIN;
}

export type SequenceResult =
  | { readonly kind: "assigned"; readonly seq: Seq; readonly nextSeq: Seq }
  /** Rule N6: nothing is assigned, and the server enters the `sequence-exhausted` hold. */
  | { readonly kind: "exhausted" };

/** The next sequence a vault would assign, never at or below its head. */
function candidate(vault: Vault): bigint {
  return vault.nextSeq > vault.head ? vault.nextSeq : vault.head + 1n;
}

/**
 * Assigns one sequence. Interpretation of rule N6: the stored `nextSeq` must itself stay a valid
 * `Seq`, so the last value that can be assigned is 2^63 - 2. Assigning it would leave
 * `nextSeq` at 2^63 - 1, and the following assignment is refused.
 */
export function assignSequence(vault: Vault): SequenceResult {
  const seq = candidate(vault);
  if (seq >= INT63_MAX) return { kind: "exhausted" };
  return { kind: "assigned", seq: toSeq(seq), nextSeq: toSeq(seq + 1n) };
}

export type RestartAdvance =
  | { readonly kind: "advanced"; readonly nextSeq: Seq }
  | { readonly kind: "exhausted" };

/**
 * FR-115: the vault's next sequence moved forward by the gap, before any assignment. A gap that
 * would pass 2^63 - 1 assigns nothing and is answered as exhaustion (rule N6).
 */
export function advanceForRestart(vault: Vault, gap: bigint): RestartAdvance {
  const next = candidate(vault) + gap;
  if (next >= INT63_MAX) return { kind: "exhausted" };
  return { kind: "advanced", nextSeq: toSeq(next) };
}
