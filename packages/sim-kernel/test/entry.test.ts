import assert from "node:assert/strict";
import { test } from "node:test";
import * as entry from "#src/index.js";

test("the package entry point exports the kernel foundations", () => {
  assert.equal(entry.CRASH_POINTS.length, 34);
  assert.equal(typeof entry.RandomStreams, "function");
  assert.equal(typeof entry.Scheduler, "function");
  assert.equal(typeof entry.Trace, "function");
  assert.equal(typeof entry.withAmbientGuard, "function");
  assert.equal(typeof entry.SimNetwork, "function");
  assert.equal(typeof entry.EffectDriver, "function");
});
