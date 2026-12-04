/**
 * The fault registry (research R-17, contract section 3). A fault type is a registration with an
 * ID, its own `fault:<id>` random stream and an enabled flag. Registering a type draws nothing and
 * installs nothing. Only an enabled type is installed, and it can draw only from its own stream, so
 * a registered but disabled type changes nothing about a run (SP-221, FR-114), and enabling one type
 * cannot shift the random choices of any other.
 *
 * A later feature, such as `simulation-harness`, adds fault types by passing more registrations,
 * never by changing the kernel's own (FR-114). Each family of faults acts through the extension
 * point it needs in `FaultHooks`: network faults through `network`. Later families add their own
 * hooks there, and a type only ever sees the hooks, never the run's other streams. A hook added
 * after the first families is optional in the type, so a test's own hooks need not name it, and a
 * type that needs it refuses to install without it.
 */

import type { ClockSkewSource } from "../clocks.js";
import type { FlushDelays, RandomCrashes, RandomDeviceFaults } from "../driver.js";
import type { RandomMessageFaults } from "../network.js";
import { faultStreamLabel, type RandomStream, type RandomStreams } from "../rng.js";
import type { TraceField } from "../trace.js";
import type { ServerStateHooks } from "./restore-faults.js";

/** The fault types this feature registers (contract section 3). */
export const FAULT_IDS = [
  "message-loss",
  "message-duplicate",
  "message-reorder",
  "message-delay",
  "partition",
  "server-crash",
  "device-crash",
  "clock-skew",
  "restore-older-journal",
  "rebuild-journal",
  "device-state-loss",
  "device-clone",
  "flush-delay",
  "secret-loss",
  "live-connection-down",
  "restart-gap-collide",
] as const;
export type FaultId = (typeof FAULT_IDS)[number];

/** The extension points a fault type can act through. */
export interface FaultHooks {
  /** Adds a source of random message faults to the simulated network. */
  readonly network: { addRandomFaults(source: RandomMessageFaults): void };
  /** Adds a source of random server and device crashes, each restarted after a drawn downtime. */
  readonly crashes: { addRandomCrashes(source: RandomCrashes): void };
  /** Adds a source of skew on the device wall clocks, never on the kernel's virtual time. */
  readonly clock: { addSkew(source: ClockSkewSource): void };
  /** Adds a source of delays on the flush of durable writes. The driver always provides it. */
  readonly storage?: { addFlushDelays(source: FlushDelays): void };
  /** Adds a source of lost and cloned device state. The driver always provides it. */
  readonly devices?: { addRandomDeviceFaults(source: RandomDeviceFaults): void };
  /** The current virtual time. */
  readonly now: () => number;
  /** Writes one entry to the run's trace. */
  readonly record: (kind: string, fields: readonly TraceField[]) => void;
  /** Reads and, while the server is down, changes the server's durable state (restore faults). */
  readonly server: ServerStateHooks;
}

/** What an enabled fault type is given when it is installed. */
export interface FaultContext extends FaultHooks {
  readonly id: string;
  /** The type's own `fault:<id>` stream. It is the only randomness the type may use (K4). */
  readonly random: RandomStream;
}

/** One fault type. */
export interface FaultRegistration {
  /** Unique within a run, in lower case words joined by hyphens, such as `message-loss`. */
  readonly id: string;
  /** Called once, before the run starts, and only when the type is enabled. */
  readonly install: (context: FaultContext) => void;
}

/** The fault types of one run, and which of them are enabled. */
export interface FaultSetup {
  /** Every type to register, in installation order. */
  readonly registrations: readonly FaultRegistration[];
  /** The IDs to enable. Every other registered type stays disabled. Defaults to none. */
  readonly enabled?: readonly string[];
  /**
   * The data this setup was built from, when it was built from a catalogue. A run's decision log
   * carries it, so a replay rebuilds the same fault types (FR-112).
   */
  readonly plan?: FaultPlan;
}

/** One fault type of a plan: its registry ID and the options its catalogue factory is given. */
export interface FaultPlanEntry {
  readonly id: string;
  /** Plain data only, so the plan can be written to a regression file. */
  readonly options?: object;
}

/**
 * A fault setup as plain data, which a catalogue of factories turns back into registrations. It is
 * what a decision log records of a run's faults.
 */
export interface FaultPlan {
  /** Every type to register, in installation order. */
  readonly types: readonly FaultPlanEntry[];
  /** The IDs to enable. */
  readonly enabled: readonly string[];
  /**
   * Set when the run's enabled types were built without a plan, so their options are unknown and
   * the log cannot rebuild them. A replay of such a log is refused rather than run without them.
   */
  readonly unrecorded?: true;
}

/** Thrown when a fault setup cannot be honoured, which is always a bug in the caller. */
export class FaultRegistryError extends Error {
  override readonly name = "FaultRegistryError";
}

const FAULT_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

interface Registered {
  readonly registration: FaultRegistration;
  readonly enabled: boolean;
  readonly random: RandomStream;
}

/** The registered fault types of one run, over the run's own random streams. */
export class FaultRegistry {
  private readonly streams: RandomStreams;
  private readonly registered = new Map<string, Registered>();
  private installed = false;

  constructor(streams: RandomStreams, setup?: FaultSetup) {
    this.streams = streams;
    if (setup === undefined) return;
    const enabled = new Set(setup.enabled ?? []);
    for (const registration of setup.registrations) {
      this.register(registration, { enabled: enabled.has(registration.id) });
    }
    for (const id of enabled) {
      if (!this.registered.has(id)) {
        throw new FaultRegistryError(`fault ${id} is enabled but was never registered`);
      }
    }
  }

  /**
   * Registers a type and its `fault:<id>` stream. A disabled type's stream holds no generator, so
   * any draw from it throws rather than silently changing the run.
   */
  register(registration: FaultRegistration, options: { readonly enabled?: boolean } = {}): void {
    if (this.installed) throw new FaultRegistryError("faults are already installed");
    const { id } = registration;
    if (!FAULT_ID_PATTERN.test(id)) {
      throw new FaultRegistryError(`fault ID "${id}" must be lower case words joined by hyphens`);
    }
    if (this.registered.has(id)) throw new FaultRegistryError(`fault ${id} is already registered`);
    const enabled = options.enabled === true;
    const random = this.streams.register(faultStreamLabel(id), { enabled });
    this.registered.set(id, { registration, enabled, random });
  }

  /** Registered IDs, in registration order. */
  ids(): readonly string[] {
    return [...this.registered.keys()];
  }

  /** Enabled IDs, in registration order. */
  enabledIds(): readonly string[] {
    return [...this.registered.values()]
      .filter((entry) => entry.enabled)
      .map((entry) => entry.registration.id);
  }

  isEnabled(id: string): boolean {
    return this.registered.get(id)?.enabled === true;
  }

  /** Installs every enabled type, in registration order, once. A disabled type is never called. */
  install(hooks: FaultHooks): void {
    if (this.installed) throw new FaultRegistryError("faults are already installed");
    this.installed = true;
    for (const { registration, enabled, random } of this.registered.values()) {
      if (!enabled) continue;
      hooks.record("fault-enabled", [["fault", registration.id]]);
      registration.install({ ...hooks, id: registration.id, random });
    }
  }
}
