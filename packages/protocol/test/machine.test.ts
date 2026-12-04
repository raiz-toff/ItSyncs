import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  breaksDurableEffectRule,
  type DeviceEnv,
  DURABLE_EFFECT_KINDS,
  type EffectBase,
  isDurableEffectKind,
  type Machine,
  PRODUCT_NAME,
  type ServerEnv,
  type Step,
  toServerTimeMs,
} from "#src/index.js";

const CONTRACT = fileURLToPath(
  new URL("../../../../specs/001-sync-protocol/contracts/machine-interface.md", import.meta.url),
);

const effect = (kind: string, id = 1): EffectBase => ({ id, kind });

test("the durable effect list equals the contract's, in its order", () => {
  const text = readFileSync(CONTRACT, "utf8");
  const line = text.split("\n").find((l) => l.startsWith("**Durable effects** are"));
  assert.ok(line);
  const named = [...line.matchAll(/`([a-z-]+)`/g)].map((m) => m[1]);
  assert.deepEqual([...DURABLE_EFFECT_KINDS], named);
  assert.equal(DURABLE_EFFECT_KINDS.length, 13);
});

test("a kind is durable only when the contract lists it", () => {
  for (const kind of DURABLE_EFFECT_KINDS) assert.ok(isDurableEffectKind(kind), kind);
  for (const kind of [
    "send",
    "alert",
    "schedule-timer",
    "load-boot",
    "hash-content",
    "",
    "COMMIT",
  ]) {
    assert.equal(isDurableEffectKind(kind), false, kind);
  }
});

test("M3: a step with a durable effect emits only that effect", () => {
  assert.equal(breaksDurableEffectRule([]), false);
  assert.equal(breaksDurableEffectRule([effect("commit")]), false);
  assert.equal(breaksDurableEffectRule([effect("send")]), false);
  assert.equal(breaksDurableEffectRule([effect("send"), effect("alert", 2)]), false);
  assert.equal(breaksDurableEffectRule([effect("commit"), effect("send", 2)]), true);
  assert.equal(breaksDurableEffectRule([effect("send"), effect("device-commit", 2)]), true);
  assert.equal(breaksDurableEffectRule([effect("commit"), effect("commit", 2)]), true);
});

test("the machine shapes compose, and a device env has no clock", () => {
  const device: DeviceEnv = { random: (n) => new Uint8Array(n) };
  assert.equal("nowMs" in device, false);
  const server: ServerEnv = { ...device, nowMs: () => toServerTimeMs(5) };
  assert.equal(server.nowMs(), 5);
  const counter: Machine<number, "tick", EffectBase, DeviceEnv> = {
    start: () => 0,
    step: (state): Step<number, EffectBase> => ({
      state: state + 1,
      effects: [effect("send", state)],
    }),
  };
  const first = counter.step(counter.start({} as never), "tick", device);
  assert.equal(first.state, 1);
  assert.deepEqual(first.effects, [{ id: 0, kind: "send" }]);
});

test("the product name is one constant", () => {
  assert.equal(PRODUCT_NAME, "ItSyncs");
});
