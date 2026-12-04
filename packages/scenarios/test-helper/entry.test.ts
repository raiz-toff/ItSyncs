import assert from "node:assert/strict";
import { test } from "node:test";
import * as entry from "#src/index.js";

test("the package entry point exports the scenario helper and the world", () => {
  assert.equal(typeof entry.scenario, "function");
  assert.equal(typeof entry.runScenario, "function");
  assert.equal(typeof entry.World, "function");
});
