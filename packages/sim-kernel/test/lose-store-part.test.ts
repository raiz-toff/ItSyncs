/**
 * The scripted step `lose-device-store-part`: a partial `device-state-loss`. One logical store of a
 * down device is lost with its stamp while the others keep their data (FR-063, SP-262).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256ContentHash, utf8Encode, type VaultPath } from "@obsidockd/protocol";
import { SERVER_NODE } from "#src/network.js";
import { ScriptedRun, type ScriptedStep } from "#src/run.js";

const PATH = "notes/a.md" as VaultPath;
const C2 = utf8Encode("content two");

/** A's save of C2 is queued and never acknowledged, because the server is down. */
function queuedWhileServerDown(): ScriptedRun {
  const run = new ScriptedRun();
  run.apply({ kind: "settle" });
  run.apply({ kind: "crash", node: SERVER_NODE });
  const save: ScriptedStep = {
    kind: "save",
    device: "A",
    path: PATH,
    content: C2,
    derived: "local",
  };
  run.apply(save);
  run.apply({ kind: "settle" });
  return run;
}

test("losing only the queue keeps the other logical stores, and the store no longer loads", () => {
  const run = queuedWhileServerDown();
  const before = run.syncStateOf("A");
  assert.notEqual(before, null);
  assert.equal(run.truth().devices.find((d) => d.device === "A")?.queue.length, 1);
  run.apply({ kind: "lose-device-store-part", device: "A", store: "queue" });

  assert.equal(run.driver.isUp("A"), false, "the device is down");
  assert.deepEqual(run.syncStateOf("A"), before, "the sync state, with nonce and cursor, stays");
  assert.equal(run.truth().devices.find((d) => d.device === "A")?.queue.length, 0);
  assert.deepEqual(run.deviceDoubles("A").store.load(), { kind: "lost" });
});

test("the partial loss is on the record as a store destruction naming the queued content", () => {
  const run = queuedWhileServerDown();
  run.apply({ kind: "lose-device-store-part", device: "A", store: "queue" });
  const destroyed = run.ledger.log.storesDestroyed.filter((event) => event.device === "A");
  assert.equal(destroyed.length, 1);
  assert.ok(destroyed[0]?.storeHashes.includes(sha256ContentHash(C2)));
  assert.ok(
    destroyed[0]?.localFiles.some(
      (file) => file.path === PATH && file.contentHash === sha256ContentHash(C2),
    ),
  );
});

test("the device reconciles and offers the queued content, and every invariant holds", () => {
  const run = queuedWhileServerDown();
  run.apply({ kind: "lose-device-store-part", device: "A", store: "queue" });
  run.apply({ kind: "restart", node: SERVER_NODE });
  run.apply({ kind: "restart", node: "A" });
  run.apply({ kind: "settle" });
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  assert.ok(
    run
      .truth()
      .server.revisions.some(
        (revision) =>
          revision.path === PATH &&
          revision.state === "live" &&
          revision.contentHash === sha256ContentHash(C2),
      ),
  );
});
