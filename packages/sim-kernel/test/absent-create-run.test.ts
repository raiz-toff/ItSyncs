/**
 * Owner decisions X and AC of 2026-11-23, with the real device and server cores under every
 * invariant.
 *
 * X: device A queues a create while the server is down and crashes; the user deletes the file; A
 * restarts and records the create absent; A crashes again and the user puts another file at the
 * same path; A restarts. The file found there is its own new file, the absent create is still sent
 * and binds a missing file, and no invariant objects.
 *
 * AH (2026-11-24): the same when the user puts the file there while A runs: nothing clears the mark.
 *
 * AC: the user deletes a queued create's file under a folder the device now excludes. No delete is
 * sent, the create is, and the file it binds is missing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceStoreSnapshot, VaultPath } from "@obsidockd/protocol";
import { SERVER_NODE } from "#src/network.js";
import { ScriptedRun } from "#src/run.js";

const N = "notes/n.md" as VaultPath;
const M = "notes/m.md" as VaultPath;
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Device A's durable store, as its machine mirrors it. */
function storeOf(run: ScriptedRun): DeviceStoreSnapshot {
  const state = run.driver.stateOf("A") as { readonly store: DeviceStoreSnapshot | null };
  assert.ok(state.store !== null);
  return state.store;
}

function queueOf(run: ScriptedRun): string[] {
  return storeOf(run).queue.map((q) => `${q.kind}${q.foundAbsent === true ? " (absent)" : ""}`);
}

/** A queued create of N on A whose file vanished while A was down, recorded absent at a start. */
function recordedAbsent(): ScriptedRun {
  const run = new ScriptedRun({ seed: 1 });
  run.apply({ kind: "settle" });
  run.apply({ kind: "crash", node: SERVER_NODE });
  run.apply({ kind: "save", device: "A", path: N, content: bytes("first file"), derived: "none" });
  run.apply({ kind: "advance", ms: 2000 });
  run.apply({ kind: "crash", node: "A" });
  run.apply({ kind: "delete", device: "A", path: N });
  run.apply({ kind: "restart", node: "A" });
  run.apply({ kind: "advance", ms: 5000 });
  assert.deepEqual(queueOf(run), ["create (absent)"]);
  run.apply({ kind: "crash", node: "A" });
  return run;
}

function finish(run: ScriptedRun, running = false): void {
  if (!running) run.apply({ kind: "restart", node: "A" });
  run.apply({ kind: "advance", ms: 5000 });
  assert.deepEqual(queueOf(run), ["create (absent)", "create"], "the found file is a new file");
  run.apply({ kind: "restart", node: SERVER_NODE });
  run.apply({ kind: "settle" });
  run.apply({ kind: "advance", ms: 120_000 });
  run.apply({ kind: "settle" });
  const result = run.finish();
  assert.deepEqual(
    result.violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
  const store = storeOf(run);
  assert.deepEqual(
    store.missing.map((m) => m.path),
    [N],
    "the absent create bound a missing file where it was created",
  );
  assert.equal(store.queue.length, 0);
}

test("decision X: a file saved at an absent create's path while the device is down is a new file, under every invariant", () => {
  const run = recordedAbsent();
  run.apply({
    kind: "save",
    device: "A",
    path: N,
    content: bytes("another file"),
    derived: "none",
  });
  finish(run);
});

test("decision X: a file moved onto an absent create's path while the device is down is a new file, under every invariant", () => {
  const run = recordedAbsent();
  run.apply({
    kind: "save",
    device: "A",
    path: M,
    content: bytes("another file"),
    derived: "none",
  });
  run.apply({ kind: "move", device: "A", fromPath: M, toPath: N });
  finish(run);
});

test("decision AH: a file saved at an absent create's path while the device runs is a new file too, under every invariant", () => {
  const run = recordedAbsent();
  run.apply({ kind: "restart", node: "A" });
  run.apply({ kind: "advance", ms: 5000 });
  assert.deepEqual(queueOf(run), ["create (absent)"]);
  run.apply({
    kind: "save",
    device: "A",
    path: N,
    content: bytes("another file"),
    derived: "none",
  });
  finish(run, true);
});

test("decision AC: a queued create whose file the user deletes under an exclusion is still sent and binds a missing file, under every invariant", () => {
  const run = new ScriptedRun({ seed: 1 });
  run.apply({ kind: "settle" });
  run.apply({ kind: "crash", node: SERVER_NODE });
  run.apply({ kind: "save", device: "A", path: N, content: bytes("first file"), derived: "none" });
  run.apply({ kind: "advance", ms: 2000 });
  run.apply({ kind: "selective-sync", device: "A", excludedFolders: ["notes" as VaultPath] });
  run.apply({ kind: "advance", ms: 2000 });
  run.apply({ kind: "delete", device: "A", path: N });
  run.apply({ kind: "advance", ms: 2000 });
  assert.deepEqual(queueOf(run), ["create (absent)"], "no delete is recorded");
  run.apply({ kind: "restart", node: SERVER_NODE });
  run.apply({ kind: "settle" });
  run.apply({ kind: "advance", ms: 120_000 });
  run.apply({ kind: "settle" });
  const result = run.finish();
  assert.deepEqual(
    result.violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
  const store = storeOf(run);
  assert.deepEqual(
    store.missing.map((m) => m.path),
    [N],
  );
  assert.equal(store.queue.length, 0, "the create was sent and acknowledged");
});
