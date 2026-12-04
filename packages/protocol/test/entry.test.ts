import assert from "node:assert/strict";
import { test } from "node:test";
import * as entry from "#src/index.js";

test("the package entry point exports the protocol", () => {
  assert.equal(entry.PRODUCT_NAME, "ItSyncs");
  const names = Object.keys(entry);
  for (const name of [
    "PROTOCOL_VERSION_CURRENT",
    "VERSION_1_CODEC",
    "decodeRequestV1",
    "decodeResponse",
    "encodeResponse",
    "canonicalRequest",
    "TABLE_O",
    "TABLE_R",
    "toSeq",
    "isOperationId",
    "createVersionRegistry",
  ]) {
    assert.ok(names.includes(name), name);
  }
});
