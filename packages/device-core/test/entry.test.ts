import assert from "node:assert/strict";
import { test } from "node:test";
import * as entry from "#src/index.js";
import { deviceMachine } from "#src/machine.js";

test("the package entry point exports the device machine and nothing else at runtime", () => {
  assert.deepEqual(Object.keys(entry), ["deviceMachine"]);
  assert.equal(entry.deviceMachine, deviceMachine);
});
