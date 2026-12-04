import assert from "node:assert/strict";
import { test } from "node:test";
import { type HistoryCheck, INT63_MAX, type Seq, toSafeCount, toSeq } from "@obsidockd/protocol";
import {
  advanceForRestart,
  assignSequence,
  drawRestartGap,
  GAP_MAX,
  GAP_MIN,
  MAX_GAP_DRAWS,
} from "#src/journal/sequence.js";
import type { Vault } from "#src/ports/index.js";

function vault(nextSeq: bigint, head: bigint): Vault {
  return {
    vaultId: "vault-1",
    nextSeq: toSeq(nextSeq),
    head: toSeq(head),
    headCheck: "A".repeat(43) as HistoryCheck,
    entryCount: toSafeCount(0),
  };
}

/** Feeds exactly the given 64-bit values, eight big-endian bytes each. */
function source(values: readonly bigint[]): { random: (n: number) => Uint8Array; draws: number } {
  const state = { draws: 0 };
  return {
    random(n: number): Uint8Array {
      assert.equal(n, 8, "the gap draws 64 bits at a time");
      const value = values[state.draws] ?? 0n;
      state.draws++;
      const out = new Uint8Array(8);
      for (let i = 0; i < 8; i++) out[i] = Number((value >> BigInt(8 * (7 - i))) & 255n);
      return out;
    },
    get draws() {
      return state.draws;
    },
  };
}

const RANGE = GAP_MAX - GAP_MIN + 1n;
const TWO_64 = 1n << 64n;
const LIMIT = TWO_64 - (TWO_64 % RANGE);

test("FR-007: each assignment is strictly above the last, and nextSeq moves past it", () => {
  let current = vault(1n, 0n);
  let last = current.head;
  for (let i = 0; i < 5; i++) {
    const result = assignSequence(current);
    assert.equal(result.kind, "assigned");
    if (result.kind !== "assigned") return;
    assert.ok(result.seq > last);
    assert.equal(result.nextSeq, result.seq + 1n);
    last = result.seq;
    current = { ...current, head: result.seq, nextSeq: result.nextSeq };
  }
});

test("FR-007: a nextSeq at or below the head never reuses a sequence", () => {
  const result = assignSequence(vault(5n, 9n));
  assert.deepEqual(result, { kind: "assigned", seq: 10n, nextSeq: 11n });
});

test("FR-007: sequences above 2^53 stay exact bigints", () => {
  const big = (1n << 60n) + 7n;
  const result = assignSequence(vault(big, big - 1n));
  assert.deepEqual(result, { kind: "assigned", seq: big, nextSeq: big + 1n });
  assert.equal(typeof (result.kind === "assigned" ? result.seq : 0n), "bigint");
});

test("N5: the gap is drawn from 2^32 to 2^33 inclusive by rejection sampling over 64 bits", () => {
  assert.equal(drawRestartGap(source([0n]).random), GAP_MIN, "the smallest draw gives 2^32");
  assert.equal(drawRestartGap(source([RANGE - 1n]).random), GAP_MAX, "the top of one range");
  assert.equal(drawRestartGap(source([RANGE]).random), GAP_MIN, "the next range starts again");
  assert.equal(drawRestartGap(source([LIMIT - 1n]).random), GAP_MAX, "the last accepted draw");
  const rejected = source([LIMIT, TWO_64 - 1n, 5n]);
  assert.equal(
    drawRestartGap(rejected.random),
    GAP_MIN + 5n,
    "a draw at or above the limit is redrawn",
  );
  assert.equal(rejected.draws, 3);
});

test("N5: a source that only ever gives rejected draws still ends, at the smallest gap", () => {
  const broken = source(Array.from({ length: MAX_GAP_DRAWS + 5 }, () => TWO_64 - 1n));
  assert.equal(drawRestartGap(broken.random), GAP_MIN);
  assert.equal(broken.draws, MAX_GAP_DRAWS);
});

test("N5: every gap lies in the range, over many fair draws", () => {
  let seed = 0x9e3779b97f4a7c15n;
  const random = (n: number): Uint8Array => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) % TWO_64;
      out[i] = Number(seed >> 56n);
    }
    return out;
  };
  for (let i = 0; i < 2000; i++) {
    const gap = drawRestartGap(random);
    assert.ok(gap >= GAP_MIN && gap <= GAP_MAX, `${gap}`);
  }
});

test("FR-115: a restart moves nextSeq forward by the gap before any assignment", () => {
  const result = advanceForRestart(vault(101n, 100n), GAP_MIN);
  assert.deepEqual(result, { kind: "advanced", nextSeq: 101n + GAP_MIN });
  const after = assignSequence(vault(101n + GAP_MIN, 100n));
  assert.equal(after.kind === "assigned" ? after.seq : null, 101n + GAP_MIN);
});

test("FR-115: the gap is added beyond the head when nextSeq lags it", () => {
  assert.deepEqual(advanceForRestart(vault(3n, 50n), GAP_MAX), {
    kind: "advanced",
    nextSeq: 51n + GAP_MAX,
  });
});

test("N6: an assignment that would pass 2^63 - 1 assigns nothing", () => {
  assert.deepEqual(assignSequence(vault(INT63_MAX, INT63_MAX - 1n)), { kind: "exhausted" });
  assert.deepEqual(assignSequence(vault(INT63_MAX - 1n, INT63_MAX - 2n)).kind, "assigned");
  const last = assignSequence(vault(INT63_MAX - 1n, INT63_MAX - 2n));
  assert.ok(last.kind === "assigned" && last.nextSeq === INT63_MAX);
});

test("N6: a restart gap that would pass 2^63 - 1 is answered as exhaustion", () => {
  const near = INT63_MAX - GAP_MIN;
  assert.deepEqual(advanceForRestart(vault(near, near - 1n), GAP_MIN), { kind: "exhausted" });
  const result = advanceForRestart(vault(near - 1n, near - 2n), GAP_MIN);
  assert.ok(result.kind === "advanced" && (result.nextSeq as Seq) === INT63_MAX - 1n);
  assert.deepEqual(assignSequence({ ...vault(0n, near - 2n), nextSeq: (INT63_MAX - 1n) as Seq }), {
    kind: "assigned",
    seq: INT63_MAX - 1n,
    nextSeq: INT63_MAX,
  });
});
