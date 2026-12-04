/**
 * Version selection (T232: FR-086, FR-088, FR-094). The pure selection functions read a hand-built
 * `CapabilitiesResponse`. A device that supports several versions asks the server for its
 * capabilities before its first sequenced request (`server-capabilities.test.ts`), so the machine
 * tests here answer that request first.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type CapabilitiesResponse,
  PROTOCOL_VERSION_CURRENT,
  type Rejection,
} from "@obsidockd/protocol";
import {
  DEFAULT_DEVICE_VERSIONS,
  decideFromCapabilities,
  deviceVersions,
  highestCommon,
  initialVersion,
  sendingAt,
  serverVersions,
  versionAfterUnsupported,
  versionFromCapabilities,
} from "#src/versions.js";
import { A_MD, C2, E1, page, Rig, rejection, text } from "./harness.js";

function capabilities(
  currentVersion: number,
  previousVersion: number | null,
): CapabilitiesResponse {
  return {
    version: currentVersion,
    epoch: E1,
    currentVersion,
    previousVersion,
    chunkSize: 65_536,
    singleHost: true,
  };
}

function unsupported(supportedVersions: number[]): Rejection {
  return { ...rejection(null, "version-unsupported"), supportedVersions };
}

/**
 * A synced device with one queued edit pushed. A device with several versions asks for the
 * server's capabilities first, and `answer` is what the server states.
 */
function editRig(protocolVersions: readonly number[], answer?: CapabilitiesResponse): Rig {
  const rig = Rig.synced({ protocolVersions });
  rig.boot();
  if (answer !== undefined) {
    assert.equal(rig.capabilitiesAsked.length, 1);
    rig.input({ kind: "capabilities", capabilities: answer });
  }
  const pull = rig.lastSent();
  assert.equal(pull.kind, "pull");
  rig.input({ kind: "response", response: page(pull.nonce.counter, []) });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.equal(rig.lastSent().kind, "push");
  return rig;
}

test("a device supports the current version unless configured otherwise", () => {
  assert.deepEqual(deviceVersions(undefined), [PROTOCOL_VERSION_CURRENT]);
  assert.deepEqual(DEFAULT_DEVICE_VERSIONS, [PROTOCOL_VERSION_CURRENT]);
  assert.deepEqual(deviceVersions([2, 1, 2]), [1, 2], "lowest first, without repeats");
  assert.throws(() => deviceVersions([]), RangeError);
  assert.throws(() => deviceVersions([-1]), RangeError);
  assert.throws(() => deviceVersions([1.5]), RangeError);
  assert.equal(initialVersion([0, 1, 2]), 2, "it sends at its highest version at first");
});

test("FR-094: the server's capabilities name its current and previous versions", () => {
  assert.deepEqual(serverVersions(capabilities(1, null)), [1], "no previous version exists");
  assert.deepEqual(serverVersions(capabilities(1, 0)), [0, 1]);
  assert.equal(highestCommon([0, 1, 2], [1, 2, 3]), 2);
  assert.equal(highestCommon([0], [1, 2]), null);
});

test("FR-088, FR-094 (SP-176): a device supporting N+1 and N sends at N when the server's current version is N", () => {
  const n = PROTOCOL_VERSION_CURRENT;
  assert.equal(versionFromCapabilities([n, n + 1], capabilities(n, null)), n);
  assert.equal(versionFromCapabilities([n, n + 1], capabilities(n, n - 1)), n);
  assert.deepEqual(
    decideFromCapabilities(
      { supportedVersions: [n, n + 1], protocolVersion: n + 1 },
      capabilities(n, null),
    ),
    {
      kind: "send-at",
      version: n,
    },
  );
});

test("FR-088: a device that shares no version with the server must update", () => {
  assert.deepEqual(
    decideFromCapabilities({ supportedVersions: [5], protocolVersion: 5 }, capabilities(1, 0)),
    { kind: "update-needed", serverVersions: [0, 1] },
  );
});

test("versionAfterUnsupported picks the highest listed version the device supports, never the refused one", () => {
  assert.equal(versionAfterUnsupported([1, 2], 2, unsupported([0, 1])), 1);
  assert.equal(versionAfterUnsupported([0, 1], 1, unsupported([0, 1])), null, "not the same one");
  assert.equal(versionAfterUnsupported([0], 0, unsupported([1, 2])), null);
  assert.equal(versionAfterUnsupported([1, 2], 2, rejection(null, "version-unsupported")), null);
  assert.equal(versionAfterUnsupported([1, 2], 2, rejection(null, "not-authorized")), null);
});

test("sendingAt changes only the version the device sends at", () => {
  const settings = { supportedVersions: [1, 2], protocolVersion: 2, other: "kept" };
  assert.equal(sendingAt(settings, 2), settings);
  assert.deepEqual(sendingAt(settings, 1), { ...settings, protocolVersion: 1 });
});

test("FR-086: every request states the version the device sends at", () => {
  const n = PROTOCOL_VERSION_CURRENT;
  const rig = editRig([n, n + 1], capabilities(n + 1, n));
  assert.equal(rig.lastSent().version, n + 1);
  assert.equal(rig.lastSent().report.protocolVersion, n + 1);
});

test("FR-088: after version-unsupported naming a version it supports, the device resends there with the same operations", () => {
  const n = PROTOCOL_VERSION_CURRENT;
  // The server stated n + 1 when asked, and supports only n - 1 and n by the time the push lands.
  const rig = editRig([n, n + 1], capabilities(n + 1, n));
  assert.equal(rig.lastSent().version, n + 1);
  const ids = rig.lastOps().map((op) => op.operationId);
  const counter = rig.counter();
  rig.input({
    kind: "response",
    response: { ...rejection(counter, "version-unsupported"), supportedVersions: [n - 1, n] },
  });
  assert.equal(rig.state.phase.kind, "running");
  const retry = rig.lastSent();
  assert.equal(retry.kind, "push");
  assert.equal(retry.version, n);
  assert.ok(retry.nonce.counter > counter);
  assert.deepEqual(
    rig.lastOps().map((op) => op.operationId),
    ids,
  );
  assert.equal(rig.notices.length, 0, "nothing to tell the user");
});

test("FR-088, FR-016 (SP-175): a device sharing no version stops, keeps files and queue and starts no reconcile", () => {
  const n = PROTOCOL_VERSION_CURRENT;
  const rig = editRig([n - 1]);
  assert.equal(rig.lastSent().version, n - 1);
  const queue = rig.queue();
  rig.input({
    kind: "response",
    response: { ...rejection(rig.counter(), "version-unsupported"), supportedVersions: [n, n + 1] },
  });
  assert.equal(rig.state.phase.kind, "stopped");
  assert.equal(rig.notices.length, 1);
  assert.deepEqual(rig.queue(), queue);
  assert.equal(rig.read(A_MD), C2);
});
