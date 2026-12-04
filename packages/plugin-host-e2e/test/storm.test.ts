/**
 * The kill test of plugin-e2e on the fake clock, where a seed is one run. `ITSYNCS_STORM_SEED` and
 * `ITSYNCS_STORM_KILLS` name another.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { storm } from "#src/index.js";

const SEED = Number(process.env.ITSYNCS_STORM_SEED ?? 1);
const KILLS = Number(process.env.ITSYNCS_STORM_KILLS ?? 12);

test(`${KILLS} kills of every kind on the fake clock lose nothing (seed ${SEED})`, async () => {
  const result = await storm({ seed: SEED, kills: KILLS });
  const told = `${result.kills.join("\n")}\n${result.journal.slice(-60).join("\n")}`;
  assert.equal(result.unsettled, null, told);
  assert.equal(result.unfinished, null, told);
  assert.deepEqual(result.lost, [], told);
});
