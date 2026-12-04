/**
 * Owner decisions F, X and AH, INV-1: the missing item the acknowledgement of an absent-marked
 * create puts on the file it binds is explained by the absence the device recorded for that create,
 * whatever the create was answered and wherever the binding stands (seeds 43 and 109).
 *
 * Seed 43 shape: the user removes a queued create's file while the device is down; the device
 * records the create absent and sends it; the server commits it and the device binds the file
 * missing. The user later saves another file at that path while the device runs. The ledger folds
 * that file into the file that left (decision F, same path: the mark went with the create), so the
 * missing item's path is the user's file's path again, and INV-1 used to report it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceStoreSnapshot, VaultPath } from "@obsidockd/protocol";
import { SERVER_NODE } from "#src/network.js";
import { ScriptedRun } from "#src/run.js";

const N = "notes/n.md" as VaultPath;
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function storeOf(run: ScriptedRun): DeviceStoreSnapshot {
  const state = run.driver.stateOf("A") as { readonly store: DeviceStoreSnapshot | null };
  assert.ok(state.store !== null);
  return state.store;
}

/** A queued create of N whose file vanished while A was down, then sent and bound missing. */
function boundMissing(): ScriptedRun {
  const run = new ScriptedRun({ seed: 1 });
  run.apply({ kind: "settle" });
  run.apply({ kind: "crash", node: SERVER_NODE });
  run.apply({ kind: "save", device: "A", path: N, content: bytes("first file"), derived: "none" });
  run.apply({ kind: "advance", ms: 2000 });
  run.apply({ kind: "crash", node: "A" });
  run.apply({ kind: "delete", device: "A", path: N });
  run.apply({ kind: "restart", node: "A" });
  run.apply({ kind: "advance", ms: 5000 });
  run.apply({ kind: "restart", node: SERVER_NODE });
  run.apply({ kind: "settle" });
  run.apply({ kind: "advance", ms: 120_000 });
  run.apply({ kind: "settle" });
  const store = storeOf(run);
  assert.deepEqual(
    store.missing.map((m) => m.path),
    [N],
    "the absent create bound a missing file",
  );
  assert.equal(store.queue.length, 0);
  return run;
}

test("seed 43 shape: the missing item of an acknowledged absent create stands when the user later saves a file at its path", () => {
  const run = boundMissing();
  run.apply({
    kind: "save",
    device: "A",
    path: N,
    content: bytes("another file"),
    derived: "none",
  });
  run.apply({ kind: "advance", ms: 5000 });
  run.apply({ kind: "settle" });
  run.apply({ kind: "advance", ms: 120_000 });
  run.apply({ kind: "settle" });
  const result = run.finish();
  assert.deepEqual(
    result.violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});
