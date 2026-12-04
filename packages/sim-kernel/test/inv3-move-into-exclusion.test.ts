/**
 * INV-3 and owner decision H (2026-11-22): a pulled move into a folder the device excludes moves the
 * device's local file there through a `move` intent, and the file then leaves the synced set. The
 * kernel logs that move as a local move, not a removal, so INV-3 accepts it: the file is still on
 * the device. A file that then disappears from the excluded folder through an intent of the device's
 * own is still a removal, and INV-3 still reports it, since no journaled delete backs it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceInput } from "@obsidockd/device-core";
import {
  sha256ContentHash,
  toSafeCount,
  utf8Encode,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import { checkInv3 } from "#src/invariants/journal.js";
import { ScriptedRun } from "#src/run.js";
import { scriptedMachine } from "./driver-kit.js";

const PATH = "notes/a.md" as VaultPath;
const ARCHIVED = "archive/a.md" as VaultPath;
const C2 = utf8Encode("content two");
const HASH_C2 = sha256ContentHash(C2);

function intentOf(id: number, fields: Partial<VaultIntent>): VaultIntent {
  return {
    intentId: toSafeCount(id),
    action: "move",
    started: true,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
    path: PATH,
    toPath: ARCHIVED,
    contentHash: null,
    expectedSource: HASH_C2,
    expectedTarget: "absent",
    ...fields,
  };
}

const MOVE = intentOf(1, {});
const REMOVE = intentOf(2, {
  action: "remove",
  path: ARCHIVED,
  toPath: null,
  expectedSource: HASH_C2,
});

/** A device that applies `intents` one after another, starting when it starts. */
function runApplying(intents: readonly VaultIntent[]): ScriptedRun {
  let next = 0;
  const device = scriptedMachine<DeviceInput>((input) => {
    if (input.kind !== "start" && input.kind !== "effect-result") return [];
    const intent = intents[next];
    if (intent === undefined) return [];
    next++;
    return [{ kind: "vault-apply", intent }];
  });
  const server = scriptedMachine(() => []);
  const run = new ScriptedRun({
    devices: ["A"],
    deviceMachine: device.machine,
    serverMachine: server.machine,
    deferDeviceStart: true,
  });
  run.deviceDoubles("A").vault.seedFile(PATH, C2);
  run.apply({ kind: "selective-sync", device: "A", excludedFolders: ["archive" as VaultPath] });
  run.apply({ kind: "start-device", device: "A" });
  return run;
}

function localRemovals(run: ScriptedRun) {
  return checkInv3(run.truth(), run.ledger).filter((f) => f.clause === "local-removal");
}

test("decision H, INV-3: the device's move of its file into an excluded folder is a move, not a removal", () => {
  const run = runApplying([MOVE]);
  run.apply({ kind: "settle" });
  const [device] = run.truth().devices;
  assert.deepEqual(device?.removals, [], "nothing left the device");
  assert.deepEqual(
    device?.files.map((f) => [f.path, f.contentHash]),
    [[ARCHIVED, HASH_C2]],
    "the file is in the excluded folder",
  );
  assert.ok(
    run.ledger.log.localMoves.some((m) => m.fromPath === PATH && m.toPath === ARCHIVED),
    "the ledger records the local move",
  );
  assert.deepEqual(localRemovals(run), []);
});

test("near miss, INV-3: the file then taken out of the excluded folder by the device is still reported", () => {
  const run = runApplying([MOVE, REMOVE]);
  run.apply({ kind: "settle" });
  const [device] = run.truth().devices;
  assert.deepEqual(
    device?.removals.map((r) => [r.path, r.contentHash]),
    [[ARCHIVED, HASH_C2]],
  );
  const findings = localRemovals(run);
  assert.equal(findings.length, 1);
  assert.match(findings[0]?.message ?? "", /archive\/a\.md/);
});
