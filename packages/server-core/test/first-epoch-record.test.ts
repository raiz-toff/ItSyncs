/**
 * Review P7-M1: a fresh store records the epoch its first start issued, so the first device to
 * begin a reconcile and then pull is not taken for a restore by check 4b (FR-116, FR-079). The
 * harness runs bare, so nothing seeds the record for it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Response } from "@obsidockd/protocol";
import { Harness } from "./support/harness.js";
import { begin, pull, signer, VAULT, wire } from "./support/requests.js";

function show(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v}` : v));
}

test("a fresh server's first device pulls after its begin without a restore-suspected hold", () => {
  const h = new Harness({ bare: true }).start();
  const token = h.auth.tokenFor("device-n", VAULT);
  const sign = signer("device-n");
  const answers: Response[] = h.request(
    wire(begin(sign, { epoch: null, lineage: null, counter: 1n })),
    token,
  );
  assert.equal(answers[0]?.kind, "cold-start-begun", show(answers));
  const begun = answers[0] as Extract<Response, { kind: "cold-start-begun" }>;
  const lineage = begun.lineage;
  const epoch = sign.epoch(begun.epoch);
  const cursor = sign.position(
    0n,
    h.store.loadBoot().vaults[0]?.headCheck ?? ("" as never),
    begun.epoch,
  );
  const pulled = h.request(wire(pull(sign, { epoch, lineage, counter: 2n, cursor })), token);
  assert.notEqual(
    (pulled[0] as { code?: string }).code,
    "cursor-outside-history",
    `the first pull after a fresh server's first begin must not begin a restore-suspected hold: ${show(pulled)}`,
  );
});
