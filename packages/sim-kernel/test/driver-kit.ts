/** Fixtures for the network and driver tests: real doubles, real messages and scripted machines. */

import { deviceMachine } from "@obsidockd/device-core";
import {
  InMemoryDeviceIdentity,
  InMemoryDeviceStore,
  LocalVaultDouble,
  RecordingHeldItemChoices,
  RecordingStatusSink,
  ScriptedDeviceCapabilities,
  Sha256ContentHasher,
} from "@obsidockd/device-core/testing";
import {
  type DeviceEnv,
  defaultVersionRegistry,
  type EpochId,
  type Hint,
  type MachineConfig,
  type PullRequest,
  type Rejection,
  type Response,
  type ServerEnv,
  toCounter,
  toSeq,
} from "@obsidockd/protocol";
import {
  RevisionSuffixCopyPath,
  ScriptedMergePolicy,
  ScriptedPathPolicy,
} from "@obsidockd/protocol/testing";
import {
  AcceptAllAuth,
  InMemoryServerStore,
  RecordingAlertSink,
  ScriptedDeleteGuard,
  ScriptedRestoreEvidence,
  ScriptedRetention,
} from "@obsidockd/server-core/testing";
import type { DeviceMachine, DevicePorts, ServerPorts } from "#src/driver.js";
import { type RunResult, ScriptedRun, type ScriptedSchedule } from "#src/run.js";

export const CONFIG: MachineConfig = {
  paths: new ScriptedPathPolicy(),
  conflictCopyPaths: new RevisionSuffixCopyPath(),
  versions: defaultVersionRegistry(),
};

export const EPOCH = "11111111-1111-4111-8111-111111111111" as EpochId;
export const VAULT = "vault-1";

export function pullRequest(counter: bigint): PullRequest {
  return {
    version: 1,
    kind: "pull",
    vault: VAULT,
    epoch: null,
    nonce: { lineage: null, counter: toCounter(counter) },
    cursor: null,
    seen: null,
    report: {
      queueLength: 0,
      blockedCount: 0,
      heldCount: 0,
      missingCount: 0,
      lastErrorCode: null,
      protocolVersion: 1,
      softwareVersion: "test",
    },
    memberOffset: null,
    pageSize: null,
  };
}

export function rejection(counter: bigint): Rejection {
  return {
    kind: "rejection",
    version: 1,
    epoch: EPOCH,
    signedEpoch: null,
    requestCounter: toCounter(counter),
    code: "sync-unavailable",
    reason: "held",
  };
}

export function hint(head: bigint): Hint {
  return { kind: "hint", vault: VAULT, epoch: EPOCH, head: toSeq(head) };
}

export function serverPorts(overrides: Partial<ServerPorts> = {}): ServerPorts {
  return {
    store: new InMemoryServerStore(),
    retention: new ScriptedRetention(),
    evidence: new ScriptedRestoreEvidence(),
    auth: new AcceptAllAuth(EPOCH),
    guard: new ScriptedDeleteGuard(),
    merge: new ScriptedMergePolicy(),
    alerts: new RecordingAlertSink(),
    ...overrides,
  };
}

export function devicePorts(overrides: Partial<DevicePorts> = {}): DevicePorts {
  const store = new InMemoryDeviceStore();
  return {
    store,
    vault: new LocalVaultDouble({ staged: () => null }),
    hasher: new Sha256ContentHasher(),
    capabilities: new ScriptedDeviceCapabilities(),
    merge: new ScriptedMergePolicy(),
    choices: new RecordingHeldItemChoices(),
    status: new RecordingStatusSink(),
    identity: new InMemoryDeviceIdentity({ user: "user", vault: VAULT }),
    ...overrides,
  };
}

/** An effect without its `id`. The scripted machine numbers what it emits. */
export type EffectBody = Readonly<Record<string, unknown>>;

export interface ScriptedState {
  readonly nextId: number;
  readonly seen: number;
}

export interface ScriptedMachine<Input> {
  /** Typed `never` so it fits a `ServerMachine` or a `DeviceMachine`. */
  readonly machine: never;
  /** Every input this machine has stepped on, across restarts. */
  readonly inputs: Input[];
  starts(): number;
}

/** A machine that does exactly what a test says, including breaking the rules. */
export function scriptedMachine<Input extends { readonly kind: string }>(
  react: (input: Input, env: DeviceEnv & Partial<ServerEnv>) => readonly EffectBody[],
): ScriptedMachine<Input> {
  const inputs: Input[] = [];
  let starts = 0;
  const machine = {
    start(): ScriptedState {
      starts++;
      return { nextId: 1, seen: 0 };
    },
    step(state: ScriptedState, input: Input, env: DeviceEnv & Partial<ServerEnv>) {
      inputs.push(input);
      const effects = react(input, env).map((body, index) => ({
        id: state.nextId + index,
        ...body,
      }));
      return {
        state: { nextId: state.nextId + effects.length, seen: state.seen + 1 },
        effects,
      };
    },
  };
  return { machine: machine as never, inputs, starts: () => starts };
}

/** Input kinds, in the order the machine saw them. */
export function kindsOf(inputs: readonly { readonly kind: string }[]): readonly string[] {
  return inputs.map((input) => input.kind);
}

/**
 * The real device, except that every reconcile offer comes back `path-rejected`, as from a server
 * whose path interface refuses every path. The reconcile finishes with the local file kept as a
 * blocked item, so a kernel test can rely on a saved file that no machine synced being found at
 * quiescence.
 */
export const OFFERS_REFUSED: DeviceMachine = {
  start: (config) => deviceMachine.start(config),
  step(state, input, env) {
    const device = state as Parameters<typeof deviceMachine.step>[0];
    const offer = device.phase.kind === "cold-start" ? device.phase.work.offer : null;
    if (input.kind !== "response" || device.awaiting?.kind !== "offer" || offer === null) {
      return deviceMachine.step(device, input, env);
    }
    const response = input.response;
    const refused: Response = {
      kind: "offer-result",
      version: response.version,
      epoch: response.epoch,
      signedEpoch: response.signedEpoch,
      requestCounter: response.requestCounter,
      results: [{ operationId: offer.operationId, outcome: "path-rejected", reason: "scripted" }],
      seen: device.store?.state.coldStart?.snapshot ?? (null as never),
    };
    return deviceMachine.step(device, { kind: "response", response: refused }, env);
  },
};

/** `runScripted` with every reconcile offer refused. */
export function runUnsynced(schedule: ScriptedSchedule): RunResult {
  const run = new ScriptedRun({
    ...(schedule.seed === undefined ? {} : { seed: schedule.seed }),
    ...(schedule.devices === undefined ? {} : { devices: schedule.devices }),
    ...(schedule.deferDeviceStart === true ? { deferDeviceStart: true } : {}),
    deviceMachine: OFFERS_REFUSED,
  });
  for (const kind of schedule.declared ?? []) run.haltOn(kind);
  for (const step of schedule.steps) run.apply(step);
  return run.finish();
}
