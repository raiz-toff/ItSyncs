import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CHECK_ORDER,
  type CheckId,
  COLD_START_SKIPPED_CHECKS,
  type DeviceReaction,
  deviceReaction,
  isAcknowledging,
  OUTCOMES,
  type Outcome,
  type OutcomeClass,
  outcomeClass,
  REJECTION_CODES,
  type RejectionCode,
  TABLE_O,
  TABLE_R,
} from "#src/index.js";

const SPEC = fileURLToPath(new URL("../../../../specs/001-sync-protocol/spec.md", import.meta.url));
const WIRE = fileURLToPath(
  new URL("../../../../specs/001-sync-protocol/contracts/wire-protocol.md", import.meta.url),
);
const spec = readFileSync(SPEC, "utf8");
const wire = readFileSync(WIRE, "utf8");

/** The table rows between a heading line and the next blank line. */
function tableAfter(text: string, heading: string): string[][] {
  const start = text.indexOf(heading);
  assert.ok(start >= 0, `heading not found: ${heading}`);
  const rows: string[][] = [];
  let seenTable = false;
  for (const line of text.slice(start + heading.length).split("\n")) {
    if (line.startsWith("|")) {
      seenTable = true;
      const cells = line
        .split("|")
        .slice(1, -1)
        .map((c) => c.trim());
      if (cells.every((c) => /^-+$/.test(c))) continue;
      rows.push(cells);
    } else if (seenTable) {
      break;
    }
  }
  return rows.slice(1); // drop the header row
}

const backticked = (cell: string): string[] =>
  [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);

test("the outcome list is the nineteen outcomes of Table O, each once", () => {
  assert.equal(OUTCOMES.length, 19);
  assert.equal(new Set(OUTCOMES).size, 19);
  assert.deepEqual(
    TABLE_O.map((r) => r.outcome),
    [...OUTCOMES],
  );
});

test("the rejection list is the thirteen codes, each once", () => {
  assert.equal(REJECTION_CODES.length, 13);
  assert.equal(new Set(REJECTION_CODES).size, 13);
});

test("Table O data equals the spec's Table O row by row", () => {
  const rows = tableAfter(spec, "**Table O: operation outcomes**");
  assert.equal(rows.length, TABLE_O.length);
  const classOf: Record<string, OutcomeClass> = {
    Acknowledging: "acknowledging",
    Final: "final",
    "Not acknowledged": "not-acknowledged",
    Deferred: "deferred",
  };
  rows.forEach((cells, i) => {
    const expected = TABLE_O[i];
    assert.ok(expected);
    assert.deepEqual(backticked(cells[0] as string), [expected.outcome]);
    assert.equal(classOf[cells[1] as string], expected.class, expected.outcome);
    assert.equal(cells[2], expected.meaning, expected.outcome);
    assert.equal(cells[3], expected.deviceAction, expected.outcome);
  });
});

test("class counts are six acknowledging, four final, seven not acknowledged, two deferred", () => {
  const count = (c: OutcomeClass): number => OUTCOMES.filter((o) => outcomeClass(o) === c).length;
  assert.equal(count("acknowledging"), 6);
  assert.equal(count("final"), 4);
  assert.equal(count("not-acknowledged"), 7);
  assert.equal(count("deferred"), 2);
});

test("only the six acknowledging outcomes acknowledge (FR-040)", () => {
  const acknowledging: Outcome[] = [
    "committed",
    "already-present",
    "merged",
    "conflict-copy",
    "revived",
    "matched-history",
  ];
  for (const o of OUTCOMES) assert.equal(isAcknowledging(o), acknowledging.includes(o), o);
});

test("the content-missing and retry-later outcomes are the deferred class", () => {
  assert.equal(outcomeClass("content-missing"), "deferred");
  assert.equal(outcomeClass("retry-later"), "deferred");
  assert.equal(outcomeClass("stale"), "not-acknowledged");
  assert.equal(outcomeClass("held-local"), "final");
});

const EXPECTED_ORDER: CheckId[] = [
  "1",
  "2",
  "3",
  "4",
  "4a",
  "4b",
  "5",
  "6",
  "7",
  "8",
  "10",
  "11",
  "12",
];

test("the checks run in the spec's order, with no check 9", () => {
  assert.deepEqual([...CHECK_ORDER], EXPECTED_ORDER);
  assert.equal(CHECK_ORDER.includes("9" as CheckId), false);
  const specRows = tableAfter(spec, "**Table R: request-level rejections, in evaluation order**");
  assert.deepEqual(
    specRows.map((r) => r[0]),
    EXPECTED_ORDER,
  );
  // TABLE_R follows the same order, and only check 7 has two rows.
  const seen = TABLE_R.map((r) => r.check);
  assert.deepEqual([...new Set(seen)], EXPECTED_ORDER);
  for (const check of EXPECTED_ORDER) {
    assert.equal(seen.filter((c) => c === check).length, check === "7" ? 2 : 1, check);
  }
});

test("Table R data equals the spec's Table R", () => {
  const specRows = tableAfter(spec, "**Table R: request-level rejections, in evaluation order**");
  for (const cells of specRows) {
    const check = cells[0] as CheckId;
    const rows = TABLE_R.filter((r) => r.check === check);
    const specCodes = backticked(cells[2] as string).filter((c) =>
      (REJECTION_CODES as readonly string[]).includes(c),
    );
    assert.deepEqual(
      rows.map((r) => r.code).sort(),
      [...specCodes].sort(),
      `codes of check ${check}`,
    );
    for (const row of rows) {
      assert.equal(
        (cells[2] as string).includes("owner alerted"),
        row.ownerAlert,
        `owner alert of check ${check}`,
      );
      assert.equal(
        (cells[2] as string).includes("sync hold begins"),
        row.syncHold,
        `sync hold of check ${check}`,
      );
      if (row.reason !== null) {
        assert.ok((cells[2] as string).includes(`\`${row.reason}\``), `reason of check ${check}`);
      }
    }
  }
});

test("each device reaction matches the spec's wording", () => {
  const specRows = tableAfter(spec, "**Table R: request-level rejections, in evaluation order**");
  const pattern: Record<DeviceReaction, RegExp> = {
    "stop-update": /^Stop syncing and tell the user to update/,
    "stop-pair-again": /^Stop syncing and tell the user to pair again/,
    "stop-report": /^Stop syncing and report the error/,
    "wait-retry": /^Wait and retry\. No cold-start reconcile yet/,
    "cold-start": /^Cold-start reconcile/,
    "cold-start-after-hold": /^Cold-start reconcile once the hold ends/,
    "cold-start-no-lineage": /naming no lineage/,
    "ignore-continue": /ignore the response and continue under FR-043/,
  };
  for (const cells of specRows) {
    const check = cells[0] as CheckId;
    for (const row of TABLE_R.filter((r) => r.check === check)) {
      assert.match(cells[3] as string, pattern[row.reaction], `reaction of ${row.code}`);
    }
  }
});

test("deviceReaction answers by code, and by reason for an identity conflict", () => {
  const expected: Record<RejectionCode, DeviceReaction | null> = {
    "version-unsupported": "stop-update",
    "not-authorized": "stop-pair-again",
    "device-suspended": "wait-retry",
    "sync-unavailable": "wait-retry",
    "identity-conflict": null, // needs a reason
    "cursor-outside-history": "cold-start-after-hold",
    "epoch-mismatch": "cold-start",
    "nonce-regressed": "cold-start",
    "request-duplicate": "ignore-continue",
    "cursor-expired": "cold-start",
    "cursor-regressed": "cold-start",
    "envelope-unsupported": "stop-update",
    "cold-start-violation": "stop-report",
  };
  for (const code of REJECTION_CODES) assert.equal(deviceReaction(code), expected[code], code);
  assert.equal(deviceReaction("identity-conflict", "unverified-value"), "cold-start-no-lineage");
  assert.equal(deviceReaction("identity-conflict", "superseded-lineage"), "stop-pair-again");
  assert.equal(deviceReaction("epoch-mismatch", "unverified-value"), null);
});

test("a check that stops syncing never starts a reconcile, and the reverse", () => {
  const stops: DeviceReaction[] = ["stop-update", "stop-pair-again", "stop-report"];
  const reconciles: DeviceReaction[] = [
    "cold-start",
    "cold-start-after-hold",
    "cold-start-no-lineage",
  ];
  for (const row of TABLE_R) {
    assert.equal(stops.includes(row.reaction) && reconciles.includes(row.reaction), false);
  }
  // The checks that can end a device's life are the ones that tell the user to act.
  assert.deepEqual(
    TABLE_R.filter((r) => stops.includes(r.reaction)).map((r) => r.check),
    ["1", "2", "6", "11", "12"],
  );
});

test("cold-start requests skip checks 4b, 5, 8 and 10", () => {
  assert.deepEqual([...COLD_START_SKIPPED_CHECKS], ["4b", "5", "8", "10"]);
  const note = spec.slice(spec.indexOf("Cold-start requests skip checks"));
  assert.match(note, /^Cold-start requests skip checks 4b, 5, 8 and 10\./);
});

test("the wire protocol's outcome and code lists equal the data", () => {
  const block = (name: string): string[] => {
    const start = wire.indexOf(`export type ${name} =`);
    assert.ok(start >= 0);
    const end = wire.indexOf(";", start);
    return [...wire.slice(start, end).matchAll(/"([a-z-]+)"/g)].map((m) => m[1] as string);
  };
  assert.deepEqual(block("RejectionCode"), [...REJECTION_CODES]);
  assert.deepEqual(block("Outcome"), [...OUTCOMES]);
});
