import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  CRASH_POINT_GROUPS,
  CRASH_POINT_IDS,
  CRASH_POINTS,
  type CrashPointGroup,
  crashPointsInGroup,
  isCrashPointId,
} from "#src/crash-points.js";

const CONTRACT = new URL(
  "../../../../specs/001-sync-protocol/contracts/simulation-kernel.md",
  import.meta.url,
);

/** Reads the rows of the catalogue table straight from the contract's section 4. */
function contractRows(): { id: string; boundary: string }[] {
  const text = readFileSync(CONTRACT, "utf8");
  const start = text.indexOf("## 4. Crash-point catalogue");
  const end = text.indexOf("### Matrix", start);
  assert.ok(start >= 0 && end > start, "the contract still has section 4 and its matrix heading");
  const rows: { id: string; boundary: string }[] = [];
  for (const line of text.slice(start, end).split("\n")) {
    const match = /^\| \*\*([^*]+)\*\* \| (.+) \|$/.exec(line);
    if (match) rows.push({ id: match[1] as string, boundary: match[2] as string });
  }
  return rows;
}

test("the catalogue equals the contract's table, row by row and in order", () => {
  const rows = contractRows();
  assert.equal(rows.length, 34, "the contract's table parsed to 34 rows");
  assert.deepEqual(
    CRASH_POINTS.map(({ id, boundary }) => ({ id, boundary })),
    rows,
  );
});

test("the catalogue holds 34 points in the six named groups", () => {
  const sizes: Readonly<Record<CrashPointGroup, number>> = { S: 11, B: 4, D: 6, P: 4, C: 6, V: 3 };
  assert.deepEqual([...CRASH_POINT_GROUPS], ["S", "B", "D", "P", "C", "V"]);
  assert.equal(CRASH_POINTS.length, 34);
  for (const group of CRASH_POINT_GROUPS) {
    const points = crashPointsInGroup(group);
    assert.equal(points.length, sizes[group], group);
    points.forEach((point, index) => {
      assert.ok(point.id.startsWith(`${group}${index + 1}-`), point.id);
      assert.equal(point.group, group);
    });
  }
});

test("crash point IDs are unique and recognised", () => {
  assert.equal(new Set(CRASH_POINT_IDS).size, 34);
  for (const id of CRASH_POINT_IDS) assert.equal(isCrashPointId(id), true, id);
  for (const id of ["S12-unknown", "S1", "s1-received", ""]) {
    assert.equal(isCrashPointId(id), false, id);
  }
});

test("the catalogue cannot be changed at run time", () => {
  assert.ok(Object.isFrozen(CRASH_POINTS));
  assert.ok(Object.isFrozen(CRASH_POINT_IDS));
  for (const point of CRASH_POINTS) assert.ok(Object.isFrozen(point), point.id);
});
