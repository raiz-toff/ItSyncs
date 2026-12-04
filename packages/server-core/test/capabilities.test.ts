import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createVersionRegistry,
  decodeCapabilitiesResponse,
  defaultVersionRegistry,
  encodeCapabilitiesResponse,
  PROTOCOL_VERSION_CURRENT,
  PROTOCOL_VERSION_PREVIOUS,
  VERSION_1_CODEC,
} from "@obsidockd/protocol";
import {
  type CapabilityVersions,
  capabilitiesResponse,
  capabilityVersionsOf,
} from "#src/capabilities.js";
import { DEFAULT_CHUNK_SIZE } from "#src/config.js";
import type { OutboundMessage } from "#src/effects.js";
import { Harness } from "./support/harness.js";
import { E1 } from "./support/requests.js";

const FIRST_RELEASE: CapabilityVersions = { current: 1, previous: null };

/** Sends a capabilities request and returns the one answer on its connection. */
function ask(h: Harness, body: unknown, token: string | null = null): OutboundMessage {
  const connection = `caps-${h.effects.length}`;
  h.step({ kind: "request", connection, token, body });
  h.pump();
  const answers = h.sent.filter((m) => m.to !== "initiator" && m.connection === connection);
  assert.equal(answers.length, 1, "one answer per request");
  return answers[0] as OutboundMessage;
}

function capabilitiesOf(message: OutboundMessage) {
  assert.equal(message.to, "capabilities");
  assert.ok(message.to === "capabilities");
  return message.capabilities;
}

test("FR-094: the response states the versions, the chunk size and that the server is single-host", () => {
  const response = capabilitiesResponse({
    requestedVersion: 1,
    versions: { current: 2, previous: 1 },
    epoch: E1,
    chunkSize: 65_536,
  });
  assert.deepEqual(response, {
    version: 1,
    epoch: E1,
    currentVersion: 2,
    previousVersion: 1,
    chunkSize: 65_536,
    singleHost: true,
  });
});

test("SP-297: with no earlier version shipped, the response says no previous version exists", () => {
  const response = capabilitiesResponse({
    requestedVersion: 1,
    versions: FIRST_RELEASE,
    epoch: E1,
    chunkSize: DEFAULT_CHUNK_SIZE,
  });
  assert.equal(response.currentVersion, 1);
  assert.equal(response.previousVersion, null);
});

test("FR-086: the response is stated at the request's version, or at the current one", () => {
  const versions = { current: 2, previous: 1 };
  const at = (requestedVersion: number | null) =>
    capabilitiesResponse({ requestedVersion, versions, epoch: E1, chunkSize: 1 }).version;
  assert.equal(at(1), 1, "the previous version is supported");
  assert.equal(at(2), 2);
  assert.equal(at(3), 2, "a version the server does not support is answered at the current one");
  assert.equal(at(0), 2);
  assert.equal(at(null), 2, "a version that could not be read");
});

test("FR-093: single-host is always stated, and the response survives the wire codec", () => {
  const response = capabilitiesResponse({
    requestedVersion: 1,
    versions: FIRST_RELEASE,
    epoch: E1,
    chunkSize: DEFAULT_CHUNK_SIZE,
  });
  assert.equal(response.singleHost, true);
  const decoded = decodeCapabilitiesResponse(encodeCapabilitiesResponse(response));
  assert.ok(decoded.ok);
  assert.deepEqual(decoded.value, response);
});

test("FR-087: the versions come from the registry: the highest is current, the next is previous", () => {
  assert.deepEqual(capabilityVersionsOf(defaultVersionRegistry()), {
    current: PROTOCOL_VERSION_CURRENT,
    previous: PROTOCOL_VERSION_PREVIOUS,
  });
  const two = createVersionRegistry([{ ...VERSION_1_CODEC, version: 2 }, VERSION_1_CODEC]);
  assert.deepEqual(capabilityVersionsOf(two), { current: 2, previous: 1 });
});

test("SP-183: a capabilities request is answered by the server with its capabilities", () => {
  const h = new Harness({ chunkSize: 4096 }).start();
  const answer = capabilitiesOf(ask(h, { kind: "capabilities", version: 1 }));
  assert.deepEqual(answer, {
    version: 1,
    epoch: E1,
    currentVersion: PROTOCOL_VERSION_CURRENT,
    previousVersion: PROTOCOL_VERSION_PREVIOUS,
    chunkSize: 4096,
    singleHost: true,
  });
  assert.ok(decodeCapabilitiesResponse(encodeCapabilitiesResponse(answer)).ok);
});

test("FR-094: the default chunk size is stated when none is configured", () => {
  const h = new Harness().start();
  const answer = capabilitiesOf(ask(h, { kind: "capabilities", version: 1 }));
  assert.equal(answer.chunkSize, DEFAULT_CHUNK_SIZE);
});

test("FR-088: a device at an unsupported version still learns the supported ones", () => {
  const h = new Harness().start();
  const answer = capabilitiesOf(ask(h, { kind: "capabilities", version: 7 }));
  assert.equal(answer.version, PROTOCOL_VERSION_CURRENT);
  assert.equal(answer.currentVersion, PROTOCOL_VERSION_CURRENT);
});

test("FR-124: capabilities run in a transfer lane, need no token and commit nothing", () => {
  const h = new Harness().start();
  const before = h.effects.length;
  capabilitiesOf(ask(h, { kind: "capabilities", version: 1 }));
  const effects = h.effects.slice(before);
  assert.deepEqual(
    effects.map((effect) => effect.kind),
    ["send"],
    "no authentication, no read and no commit",
  );
  assert.notEqual(effects[0]?.lane, "write");
  assert.equal(h.state.lastNote, null, "nothing is marked unbuilt");
});
