/**
 * The sans-I/O machine shape (machine-interface sections 1 and 2).
 *
 * A machine is a pure function from state and input to new state and effects. The driver performs
 * the effects and feeds their results back as inputs. The rules M1 to M8 are obeyed by each
 * machine and checked by the kernel, so this module holds only the types and two helpers.
 */

import type { ServerTimeMs } from "./numbers.js";
import type { ConflictCopyPathPolicy, PathPolicy } from "./ports/index.js";
import type { VersionRegistry } from "./versions.js";

export interface Step<State, Effect> {
  readonly state: State;
  readonly effects: readonly Effect[];
}

/**
 * What `start` receives: the injected pure policies that both cores use (section 3). Each core
 * extends it with the policies only it needs, such as the crypto port on the server.
 */
export interface MachineConfig {
  readonly paths: PathPolicy;
  readonly conflictCopyPaths: ConflictCopyPathPolicy;
  readonly versions: VersionRegistry;
}

export interface Machine<State, Input, Effect, Env> {
  start(config: MachineConfig): State;
  step(state: State, input: Input, env: Env): Step<State, Effect>;
}

/** The device core has no clock (FR-008). Its only ambient input is randomness. */
export interface DeviceEnv {
  random(bytes: number): Uint8Array;
}

export interface ServerEnv extends DeviceEnv {
  nowMs(): ServerTimeMs;
}

/** The effects that write durable state (section 2). */
export const DURABLE_EFFECT_KINDS = [
  "store-content",
  "commit",
  "apply-plain-file",
  "open-upload",
  "put-chunk",
  "bind-lineage",
  "record-evidence",
  "accept-journal",
  "adopt-volume",
  "run-retention",
  "device-commit",
  "stage-content",
  "vault-apply",
] as const;

export type DurableEffectKind = (typeof DURABLE_EFFECT_KINDS)[number];

/** Rule M2: an effect is a plain serialisable object with an `id` and a `kind`. */
export interface EffectBase {
  readonly id: number;
  readonly kind: string;
}

/** An effect that writes durable state. */
export interface DurableEffectBase extends EffectBase {
  readonly kind: DurableEffectKind;
}

export function isDurableEffectKind(kind: string): kind is DurableEffectKind {
  return (DURABLE_EFFECT_KINDS as readonly string[]).includes(kind);
}

/**
 * Rule M3 for one step: a step that emits a durable effect emits only that effect. Returns true
 * when a step breaks that rule. The kernel driver uses it, and it does not judge lanes.
 */
export function breaksDurableEffectRule(effects: readonly EffectBase[]): boolean {
  return effects.length > 1 && effects.some((effect) => isDurableEffectKind(effect.kind));
}
