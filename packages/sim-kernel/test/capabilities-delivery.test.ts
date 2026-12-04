/**
 * The kernel carries a capabilities request and its answer (FR-094, wire-protocol section 7): the
 * request on a connection of its own with no token, encoded at the version it states, and the
 * answer back to the device that asked, as a `capabilities` input.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createVersionRegistry, utf8Encode, type VaultPath } from "@obsidockd/protocol";
import type { CapabilitiesWireRecord } from "#src/capabilities-wire.js";
import { ScriptedRun, type ScriptedStep } from "#src/run.js";
import {
  VERSION_ZERO,
  VERSION_ZERO_CODEC,
  VERSION_ZERO_WIRE,
  versionZeroRegistry,
} from "#src/testing/version-zero.js";

function save(device: string, path: string, text: string): ScriptedStep {
  return {
    kind: "save",
    device,
    path: path as VaultPath,
    content: utf8Encode(text),
    derived: "local",
  };
}

function versionsSentBy(run: ScriptedRun, device: string): Set<number> {
  return new Set(
    run.wire.flatMap((r) =>
      r.event === "request-sent" && r.device === device ? [r.request.version] : [],
    ),
  );
}

function firstRequestAt(run: ScriptedRun, device: string): number {
  const first = run.wire.find((r) => r.event === "request-sent" && r.device === device);
  assert.ok(first !== undefined, `${device} sent a request`);
  return first.at;
}

function records<E extends CapabilitiesWireRecord["event"]>(
  run: ScriptedRun,
  event: E,
  device: string,
): Extract<CapabilitiesWireRecord, { event: E }>[] {
  return run.capabilitiesWire.filter(
    (r): r is Extract<CapabilitiesWireRecord, { event: E }> =>
      r.event === event && r.device === device,
  );
}

test("a device with several versions asks, the server answers, and the answer reaches it", () => {
  const run = new ScriptedRun({
    protocol: {
      registry: versionZeroRegistry(),
      wires: [VERSION_ZERO_WIRE],
      deviceVersions: { A: [VERSION_ZERO, 1] },
    },
  });
  run.apply({ kind: "settle" });
  run.apply(save("A", "notes/a.md", "from A"));
  run.apply({ kind: "settle" });
  const [asked, ...more] = records(run, "capabilities-request-sent", "A");
  assert.deepEqual(more, [], "A asks once");
  assert.deepEqual(asked?.request, { kind: "capabilities", version: 1 });
  const [sent] = records(run, "capabilities-sent", "A");
  const [arrived] = records(run, "capabilities-arrived", "A");
  assert.ok(sent !== undefined && arrived !== undefined);
  assert.equal(sent.capabilities.currentVersion, 1);
  assert.equal(sent.capabilities.previousVersion, VERSION_ZERO);
  assert.equal(sent.capabilities.singleHost, true);
  assert.deepEqual(arrived.capabilities, sent.capabilities, "the bytes read back as sent");
  assert.ok(arrived.at <= firstRequestAt(run, "A"), "the answer came before any sequenced request");
  assert.deepEqual([...versionsSentBy(run, "A")], [1]);
  assert.deepEqual(records(run, "capabilities-request-sent", "B"), [], "B has one version");
  assert.deepEqual(run.finish().violations, []);
});

test("a device that supports the server's only version and a newer one sends at the server's", () => {
  const run = new ScriptedRun({
    protocol: {
      registry: createVersionRegistry([VERSION_ZERO_CODEC]),
      wires: [VERSION_ZERO_WIRE],
      deviceVersions: { A: [VERSION_ZERO, 1], B: [VERSION_ZERO] },
    },
  });
  run.apply({ kind: "settle" });
  run.apply(save("A", "notes/a.md", "from A"));
  run.apply({ kind: "settle" });
  const [sent] = records(run, "capabilities-sent", "A");
  assert.ok(sent !== undefined);
  assert.equal(sent.capabilities.version, VERSION_ZERO, "stated at the server's current version");
  assert.equal(sent.capabilities.currentVersion, VERSION_ZERO);
  assert.equal(sent.capabilities.previousVersion, null);
  assert.deepEqual([...versionsSentBy(run, "A")], [VERSION_ZERO]);
  const rejected = run.wire.some(
    (r) => r.event === "response-arrived" && r.response.kind === "rejection",
  );
  assert.equal(rejected, false, "no version-unsupported was needed");
  assert.deepEqual(run.finish().violations, []);
});

test("a lost answer times out, and the device asks again and syncs", () => {
  const run = new ScriptedRun({
    protocol: {
      registry: versionZeroRegistry(),
      wires: [VERSION_ZERO_WIRE],
      deviceVersions: { A: [VERSION_ZERO, 1] },
    },
  });
  run.apply({ kind: "crash", node: "A" });
  run.apply({
    kind: "network-fault",
    selector: { channel: "capabilities-response", to: "A" },
    fault: { kind: "drop" },
  });
  run.apply({ kind: "restart", node: "A" });
  run.apply({ kind: "settle" });
  assert.equal(records(run, "capabilities-request-sent", "A").length, 2, "asked again");
  assert.equal(records(run, "capabilities-arrived", "A").length, 1);
  run.apply(save("A", "notes/a.md", "from A"));
  run.apply({ kind: "settle" });
  const text = new TextDecoder().decode(
    run.localBytes("B", "notes/a.md" as VaultPath) ?? undefined,
  );
  assert.equal(text, "from A");
  assert.deepEqual(run.finish().violations, []);
});
