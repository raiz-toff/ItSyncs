/** Wrappers of the device machine that fail at a chosen effect, so the driver must restart (M6). */
import { type DeviceEffect, type DeviceInput, deviceMachine } from "@obsidockd/device-core";
import type { DeviceMachine } from "@obsidockd/plugin-host";

const real = deviceMachine as DeviceMachine;

export interface EffectCounter {
  readonly machine: DeviceMachine;
  readonly emitted: DeviceEffect[];
  failed: boolean;
}

/**
 * Fails once at the `n`th effect, counted from 1. `before` ends the run after the effect left the
 * machine and before it is performed, `after` once it was performed and before the machine knows.
 */
export function failingAt(n: number, when: "before" | "after"): EffectCounter {
  let target: number | null = null;
  const counter: EffectCounter = {
    emitted: [],
    failed: false,
    machine: {
      start: (config) => real.start(config),
      step: (state, input: DeviceInput, env) => {
        if (!counter.failed && input.kind === "effect-result" && input.id === target) {
          counter.failed = true;
          throw new Error("the app died after the effect");
        }
        const step = real.step(state, input, env);
        for (const effect of step.effects) {
          counter.emitted.push(effect);
          if (counter.failed || counter.emitted.length !== n) continue;
          if (when === "after") {
            target = effect.id;
          } else {
            counter.failed = true;
            throw new Error("the app died before the effect");
          }
        }
        return step;
      },
    },
  };
  return counter;
}

/** Counts effects and never fails. */
export function counting(): EffectCounter {
  return failingAt(0, "before");
}
