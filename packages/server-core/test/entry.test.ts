import assert from "node:assert/strict";
import { test } from "node:test";
import * as entry from "#src/index.js";
import { serverMachine } from "#src/machine.js";

test("the package entry point exports the server machine and nothing else at runtime", () => {
  assert.deepEqual(Object.keys(entry), ["serverMachine"]);
  assert.equal(entry.serverMachine, serverMachine);
});
