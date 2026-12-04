/** The startup scan rediscovers what a crash lost from the event list (FR-136, FR-045). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceEffect } from "#src/effects.js";
import { hashOf, path, Rig, text } from "./harness.js";

const N_MD = path("notes/n.md");
const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;

/** A ready device that cannot reach the server, so recorded items stay `recorded`. */
function offline(rig: Rig): Rig {
  rig.ready();
  rig.input({ kind: "connection-lost" });
  return rig;
}

test("FR-136: the scan records newer content of a file whose create is still queued", () => {
  // Review P3-M3: after the restart only the create holding "first" was queued.
  const rig = offline(Rig.synced());
  rig.vault.userSave(N_MD, text("first"));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((item) => item.kind),
    ["create"],
  );
  rig.vault.userSave(N_MD, text("second, the latest"));
  rig.vault.settle();
  rig.crash();
  rig.boot();
  rig.input({ kind: "connection-lost" });
  const queue = rig.queue();
  assert.deepEqual(
    queue.map((item) => [item.kind, item.contentHash]),
    [
      ["create", hashOf("first")],
      ["edit", hashOf("second, the latest")],
    ],
  );
  const create = queue[0];
  assert.deepEqual(queue[1]?.target, { kind: "queued", operationId: create?.operationId });
  assert.equal(queue[1]?.derivedFromHash, hashOf("first"));
  assert.equal(
    new TextDecoder().decode(rig.store.readStaged(hashOf("second, the latest")) ?? undefined),
    "second, the latest",
    "the newer content is staged",
  );
});

test("FR-136: the scan reads a queued create's file and records nothing when it is unchanged", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(N_MD, text("first"));
  rig.deliverEvents();
  rig.crash();
  const before = rig.emitted.length;
  rig.boot();
  rig.input({ kind: "connection-lost" });
  assert.deepEqual(
    rig.queue().map((item) => item.kind),
    ["create"],
  );
  const after = rig.emitted.slice(before);
  assert.ok(after.some(isKind("vault-read")), "the file is read");
  assert.ok(!after.some(isKind("stage-content")), "nothing is staged");
});
