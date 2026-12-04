/** The idle loop's iteration guard (machine-interface M7): a spinning machine stops and says so. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { advanceWithin, IDLE_STEP_LIMIT, SPINNING } from "#src/spin-guard.js";
import type { DeviceState } from "#src/state.js";
import { path, Rig } from "./harness.js";

test("M7: idle work that never settles stops the device with the machine-spinning code", () => {
  const rig = Rig.synced().ready();
  let steps = 0;
  const spin = (state: DeviceState): DeviceState => {
    steps++;
    return { ...state };
  };
  const out = advanceWithin(rig.state, rig.env, spin, 50);
  assert.equal(steps, 50, "the loop ends at its limit");
  assert.equal(out.lastError, SPINNING);
  assert.deepEqual(out.phase, { kind: "stopped", reason: "stop-report" });
  assert.ok(
    out.outbox.some(
      (e) => e.kind === "notify-user" && e.code === "stop-report" && e.detail.reason === SPINNING,
    ),
    "the user is told to report it",
  );
});

test("M7: idle work that settles leaves the state as it is", () => {
  const rig = Rig.synced().ready();
  const out = advanceWithin(rig.state, rig.env, (state) => state, 50);
  assert.equal(out, rig.state);
  assert.equal(out.lastError, null);
});

/** Creates in a folder the rules exclude, delivered while an effect is in flight. */
function waiting(count: number): Rig {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [path("out")] } } }).ready();
  rig.step({
    kind: "vault-event",
    event: { kind: "modify", path: path("notes/new.md"), modifiedMs: 0 },
  });
  assert.equal(rig.open?.kind, "vault-read");
  for (let n = 0; n < count; n++) {
    rig.step({
      kind: "vault-event",
      event: { kind: "create", path: path(`out/${n}.md`), modifiedMs: 0 },
    });
  }
  rig.step({ kind: "selective-sync-changed" });
  return rig;
}

test("M7: more waiting events than the limit, none of which needs an effect, are no spin", () => {
  const rig = waiting(IDLE_STEP_LIMIT + 500);
  assert.equal(rig.state.events.length, IDLE_STEP_LIMIT + 500);
  rig.run();
  assert.equal(rig.state.lastError, null);
  assert.equal(rig.state.events.length, 0);
  assert.notEqual(rig.state.phase.kind, "stopped");
});

test("M7 near miss: work that takes events and puts them back is still a spin", () => {
  const rig = waiting(3);
  const { events } = rig.state;
  const idle: DeviceState = { ...rig.state, inFlight: null, events };
  for (const spin of [
    (state: DeviceState): DeviceState => ({
      ...state,
      events: state.events.length === 0 ? events : state.events.slice(1),
    }),
    (state: DeviceState): DeviceState => ({ ...state, events: [...state.events, ...events] }),
    (state: DeviceState): DeviceState => ({ ...state, events: [...state.events].reverse() }),
  ]) {
    let steps = 0;
    const out = advanceWithin(
      idle,
      rig.env,
      (state) => {
        steps++;
        return spin(state);
      },
      50,
    );
    assert.equal(out.lastError, SPINNING);
    assert.ok(steps <= 50 + events.length * 50, `${steps} steps`);
  }
});

test("M7 near miss: a real spin after the events are recorded is caught", () => {
  const rig = waiting(100);
  const idle: DeviceState = { ...rig.state, inFlight: null };
  let steps = 0;
  const out = advanceWithin(
    idle,
    rig.env,
    (state) => {
      steps++;
      return { ...state, events: state.events.slice(1) };
    },
    50,
  );
  assert.equal(out.lastError, SPINNING);
  assert.equal(steps, 150);
});
