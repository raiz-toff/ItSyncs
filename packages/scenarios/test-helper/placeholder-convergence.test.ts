/**
 * R4-M3: a file limit explains a placeholder only while the oversized revision it names is the
 * file's current one. A device that keeps its placeholder after the file became small again has
 * not converged, and the run must say so. The real machines drive both runs.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type DeviceInput, deviceMachine } from "@obsidockd/device-core";
import type { DeviceMachine } from "@obsidockd/sim-kernel";
import { World } from "#src/world.js";

const PATH = "notes/a.md";
const LIMIT = 100;
const LARGE = "x".repeat(300);
const SMALL = "small again";

interface PageRevision {
  readonly size: number;
  readonly state: string;
}

interface PageEntry {
  readonly revisions: readonly PageRevision[];
}

/** Whether the device's state holds a placeholder for any file. */
const holdsPlaceholder = (state: unknown): boolean =>
  JSON.stringify(state, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  ).includes('"kind":"placeholder"');

/**
 * The real device, except that while it holds a placeholder it never sees a pull entry whose live
 * revision fits its limit. It keeps the placeholder and the old content for good.
 */
function placeholderKeepingDevice(): { readonly machine: DeviceMachine; dropped: number } {
  const counts = { dropped: 0 };
  const machine: DeviceMachine = {
    start: (config) => deviceMachine.start(config),
    step: (state, input, env) => {
      let seen: DeviceInput = input;
      const response = (input as { response?: { kind?: string; entries?: PageEntry[] } }).response;
      if (
        input.kind === "response" &&
        response?.kind === "pull-page" &&
        response.entries !== undefined &&
        holdsPlaceholder(state)
      ) {
        const entries = response.entries.filter(
          (entry) => !entry.revisions.some((r) => r.state === "live" && r.size <= LIMIT),
        );
        if (entries.length !== response.entries.length) {
          counts.dropped += 1;
          seen = { ...input, response: { ...response, entries } } as DeviceInput;
        }
      }
      return deviceMachine.step(state as never, seen, env);
    },
  };
  return {
    machine,
    get dropped() {
      return counts.dropped;
    },
  };
}

/** A over a file limit, F made large and then small again by B. */
function largeThenSmall(machine?: DeviceMachine): World {
  const world = new World({
    baseline: true,
    ...(machine === undefined ? {} : { deviceMachine: machine }),
  });
  world.deviceA.crash();
  world.deviceA.fileLimit(LIMIT);
  world.deviceA.restart();
  world.deviceB.edit(PATH, LARGE);
  world.settle();
  world.deviceB.edit(PATH, SMALL);
  world.settle();
  return world;
}

test("R4-M3: a device that keeps its placeholder after the file fits again has not converged", () => {
  const liar = placeholderKeepingDevice();
  const world = largeThenSmall(liar.machine);
  assert.ok(liar.dropped > 0, "the device really dropped the entry that fits");
  world.expect.serverFile(PATH).toHold(SMALL);
  const violations = world.finish().violations;
  assert.ok(
    violations.some(
      (v) =>
        v.invariant === "INV-1" &&
        /device:content: device A: .* not exempt: placeholder: that file limit has ended/.test(
          v.message,
        ),
    ),
    violations.map((v) => `${v.invariant} ${v.message}`).join("\n") || "no violations",
  );
});

test("R4-M3: the honest device converges on the file once it fits again", () => {
  const world = largeThenSmall();
  world.expect.deviceFile("A", PATH).toHold(SMALL);
  assert.deepEqual(world.finish().violations, []);
});

test("R4-M3: the file limit names the oversized revision and ends when a fitting one is current", () => {
  const world = largeThenSmall();
  const limits = world.run.ledger.log.causes.filter((cause) => cause.kind === "file-limit");
  assert.equal(limits.length, 1, "one cause, for the large revision only");
  const [limit] = limits;
  assert.ok(limit?.kind === "file-limit");
  assert.equal(limit.size, LARGE.length);
  assert.equal(limit.limit, LIMIT);
  assert.equal(world.run.ledger.causeInForce(limit), false, "the small revision ended it");
});
