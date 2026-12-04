/**
 * The profiles of random runs (contract section 3, "Profiles"). The seed picks the profile through
 * `seed % 10`, so the budget is spread evenly over them. A profile says which fault types a run
 * enables, how its journal starts and how often its workload draws each kind of chaos action.
 *
 * A profile names its fault types by registry ID, never by importing them, and a run builds them
 * from a catalogue of factories. A type a profile names that the catalogue does not hold yet is left
 * out and reported as unavailable, so a profile degrades cleanly while a fault family is still being
 * written, and starts using the type as soon as its factory is added to the catalogue.
 *
 * Seeds ending in 9 run `mixed-version`: one device sends at the synthetic previous protocol version
 * (`testing/version-zero.ts`) while the others send at the current one. A profile this feature does
 * not have throws `ProfileNotImplementedError`, so a caller can skip it and list it.
 *
 * Everything here is a pure function of the seed: nothing draws from a random stream.
 */

import { type DeviceId, INT63_MAX } from "@obsidockd/protocol";
import { type ClockSkewOptions, clockSkewFault } from "./faults/clock-skew.js";
import {
  type CrashFaultOptions,
  deviceCrashFault,
  serverCrashFault,
} from "./faults/crash-faults.js";
import {
  type MessageDelayOptions,
  type MessageDuplicateOptions,
  type MessageLossOptions,
  type MessageReorderOptions,
  messageDelayFault,
  messageDuplicateFault,
  messageLossFault,
  messageReorderFault,
  type PartitionOptions,
  partitionFault,
} from "./faults/network-faults.js";
import { FAULT_IDS, type FaultRegistration, type FaultSetup } from "./faults/registry.js";
import { CHOICE_PROFILE, type ProfileId, type RunProtocol } from "./run.js";
import { VERSION_ZERO, VERSION_ZERO_WIRE, versionZeroRegistry } from "./testing/version-zero.js";

/** The profile of a random run. */
export type RandomProfileId = Exclude<ProfileId, "scripted">;

/** The profiles this feature's random runs use, in the order of the seed table. */
export const IMPLEMENTED_PROFILES = [
  "mixed",
  "crash-heavy",
  "recovery",
  "restore",
  "high-sequence",
  "mixed-version",
] as const;
export type ImplementedProfileId = (typeof IMPLEMENTED_PROFILES)[number];

export { CHOICE_PROFILE } from "./run.js";

/** The profile that seeds ending in 9 run (T234). */
export const RESERVED_PROFILE = "mixed-version" satisfies RandomProfileId;

/** The profile for each last digit of the seed (contract section 3). */
const PROFILE_BY_DIGIT: readonly RandomProfileId[] = [
  "mixed",
  "mixed",
  "mixed",
  "mixed",
  "crash-heavy",
  "crash-heavy",
  "recovery",
  "restore",
  "high-sequence",
  RESERVED_PROFILE,
];

function assertSeed(seed: number): void {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
    throw new RangeError("seed must be an unsigned 32-bit integer");
  }
}

/** The profile a seed runs under: `seed % 10` picks it. */
export function profileForSeed(seed: number): RandomProfileId {
  assertSeed(seed);
  return PROFILE_BY_DIGIT[seed % 10] as RandomProfileId;
}

export function isImplementedProfile(profile: string): profile is ImplementedProfileId {
  return (IMPLEMENTED_PROFILES as readonly string[]).includes(profile);
}

/** Thrown when a run asks for a profile this feature does not have yet. */
export class ProfileNotImplementedError extends Error {
  override readonly name = "ProfileNotImplementedError";
  readonly profile: string;

  constructor(profile: string) {
    super(`profile ${profile} does not exist yet`);
    this.profile = profile;
  }
}

// Fault types, by registry ID.

/** One fault type a profile enables, by registry ID, with the options its factory is given. */
export interface ProfileFault {
  readonly id: string;
  readonly options?: object;
}

/** Builds one fault type's registration from a profile's options. */
export type FaultFactory = (options?: object) => FaultRegistration;

/** The fault types a run can build, by registry ID. */
export type FaultCatalogue = ReadonlyMap<string, FaultFactory>;

/**
 * The catalogue of the fault types the kernel has today, in `FAULT_IDS` order, followed by `extra`.
 * A later fault family adds its factories through `extra` (or by joining this list), and an ID
 * given in `extra` replaces the kernel's own factory.
 */
export function kernelFaultCatalogue(
  extra: Iterable<readonly [string, FaultFactory]> = [],
): FaultCatalogue {
  const own: readonly (readonly [string, FaultFactory])[] = [
    ["message-loss", (o) => messageLossFault(o as MessageLossOptions)],
    ["message-duplicate", (o) => messageDuplicateFault(o as MessageDuplicateOptions)],
    ["message-reorder", (o) => messageReorderFault(o as MessageReorderOptions)],
    ["message-delay", (o) => messageDelayFault(o as MessageDelayOptions)],
    ["partition", (o) => partitionFault(o as PartitionOptions)],
    ["server-crash", (o) => serverCrashFault(o as CrashFaultOptions)],
    ["device-crash", (o) => deviceCrashFault(o as CrashFaultOptions)],
    ["clock-skew", (o) => clockSkewFault(o as ClockSkewOptions)],
  ];
  const catalogue = new Map<string, FaultFactory>();
  const rank = (id: string): number => {
    const index = (FAULT_IDS as readonly string[]).indexOf(id);
    return index === -1 ? FAULT_IDS.length : index;
  };
  for (const [id, factory] of [...own].sort((a, b) => rank(a[0]) - rank(b[0]))) {
    catalogue.set(id, factory);
  }
  for (const [id, factory] of extra) catalogue.set(id, factory);
  return catalogue;
}

// Chaos actions.

/**
 * The actions of the owner, the web and API, and the world, as opposed to a device's user. The
 * workload draws them alongside the user actions, by the profile's weights.
 */
export const CHAOS_ACTION_KINDS = [
  "web-change",
  "disk-watcher-edit",
  "owner-hold-decision",
  "owner-restore-file",
  "owner-restore-vault",
  "owner-undo-vault-restore",
  "owner-delete-undo-point",
  "owner-confirm",
  "owner-use-disk-version",
  "retention-advance",
  "live-connection-drop",
  "crash-node",
  "wipe-device",
  "past-retention-device",
  "forged-request",
  "rollback-server",
] as const;
export type ChaosActionKind = (typeof CHAOS_ACTION_KINDS)[number];

/** How a run's journal starts. */
export type StartSequence =
  /** An empty journal, as a new server has. */
  | { readonly kind: "origin" }
  /** The journal head starts at this sequence, seeded before the devices pair (T186 seeds it). */
  | { readonly kind: "head"; readonly head: bigint };

/** What a profile is, before a seed picks its variations. */
export interface ProfileSpec {
  readonly id: ImplementedProfileId;
  /** The emphasis of the contract's profile table. */
  readonly emphasis: string;
  readonly faults: readonly ProfileFault[];
  /** About how many chaos actions a run draws in all. */
  readonly chaosActions: number;
  /** Relative weights of the chaos actions. A kind with weight 0 is never drawn. */
  readonly chaosWeights: Readonly<Record<ChaosActionKind, number>>;
}

const NO_CHAOS: Readonly<Record<ChaosActionKind, number>> = Object.fromEntries(
  CHAOS_ACTION_KINDS.map((kind) => [kind, 0]),
) as Record<ChaosActionKind, number>;

/** The everyday owner and web activity every profile has. */
const EVERYDAY: Partial<Record<ChaosActionKind, number>> = {
  "web-change": 6,
  "disk-watcher-edit": 2,
  "owner-hold-decision": 3,
  "owner-restore-file": 2,
  "owner-restore-vault": 1,
  "owner-undo-vault-restore": 1,
  "owner-delete-undo-point": 1,
  "owner-confirm": 1,
  "owner-use-disk-version": 1,
  "retention-advance": 1,
  "live-connection-drop": 2,
};

function weights(
  ...parts: readonly Partial<Record<ChaosActionKind, number>>[]
): Readonly<Record<ChaosActionKind, number>> {
  const result: Record<ChaosActionKind, number> = { ...NO_CHAOS };
  for (const part of parts) Object.assign(result, part);
  return result;
}

const CRASH_HEAVY_ODDS = { numerator: 1, denominator: 100 };

const SPECS: Readonly<Record<ImplementedProfileId, ProfileSpec>> = {
  mixed: {
    id: "mixed",
    emphasis: "All network faults, ordinary crashes, concurrent editing",
    faults: [
      { id: "message-loss" },
      { id: "message-duplicate" },
      { id: "message-reorder" },
      { id: "message-delay" },
      { id: "partition" },
      { id: "server-crash" },
      { id: "device-crash" },
      { id: "clock-skew" },
      { id: "flush-delay" },
      { id: "live-connection-down" },
    ],
    chaosActions: 30,
    chaosWeights: weights(EVERYDAY, { "crash-node": 1 }),
  },
  "crash-heavy": {
    id: "crash-heavy",
    emphasis: "Server and device crashes at random steps",
    faults: [
      { id: "server-crash", options: { odds: CRASH_HEAVY_ODDS } },
      { id: "device-crash", options: { odds: CRASH_HEAVY_ODDS } },
      { id: "flush-delay" },
      { id: "message-delay" },
    ],
    chaosActions: 40,
    chaosWeights: weights(EVERYDAY, { "crash-node": 12 }),
  },
  recovery: {
    id: "recovery",
    emphasis: "Lost state, cloned devices, past-retention devices, forged and malformed requests",
    faults: [
      { id: "device-state-loss" },
      { id: "device-clone" },
      { id: "device-crash" },
      { id: "message-loss" },
      { id: "message-duplicate" },
    ],
    chaosActions: 36,
    chaosWeights: weights(EVERYDAY, {
      "wipe-device": 4,
      "past-retention-device": 3,
      "forged-request": 4,
      "crash-node": 1,
      "owner-confirm": 3,
    }),
  },
  restore: {
    id: "restore",
    emphasis: "Restored older journal with and without evidence, rebuild-journal, lost secret",
    faults: [
      { id: "restore-older-journal" },
      { id: "rebuild-journal" },
      { id: "secret-loss" },
      { id: "server-crash" },
      { id: "message-loss" },
    ],
    chaosActions: 36,
    chaosWeights: weights(EVERYDAY, {
      "rollback-server": 4,
      "owner-confirm": 4,
      "owner-restore-vault": 3,
      "owner-undo-vault-restore": 2,
    }),
  },
  "high-sequence": {
    id: "high-sequence",
    emphasis: "Journal starts at 2^53 - 3 and crosses the safe-integer limit; some start near 2^63",
    faults: [
      { id: "message-loss" },
      { id: "message-duplicate" },
      { id: "message-delay" },
      { id: "server-crash" },
      { id: "device-crash" },
    ],
    chaosActions: 30,
    chaosWeights: weights(EVERYDAY, { "crash-node": 2 }),
  },
  "mixed-version": {
    id: "mixed-version",
    emphasis: "One device at the synthetic previous version",
    faults: [
      { id: "message-loss" },
      { id: "message-duplicate" },
      { id: "message-delay" },
      { id: "server-crash" },
      { id: "device-crash" },
    ],
    chaosActions: 30,
    chaosWeights: weights(EVERYDAY, { "crash-node": 1 }),
  },
};

/** The fixed description of an implemented profile. */
export function profileSpec(profile: string): ProfileSpec {
  if (!isImplementedProfile(profile)) throw new ProfileNotImplementedError(profile);
  return SPECS[profile];
}

// Planning one seed.

/** The devices of every random run. */
export const RANDOM_RUN_DEVICES: readonly DeviceId[] = ["A", "B", "C"];

/** The journal head a `high-sequence` run starts at: 2^53 - 3, three below the safe-integer limit. */
export const HIGH_SEQUENCE_HEAD = 2n ** 53n - 3n;

/** The fewest and most sequences a run that must reach `sequence-exhausted` has left. */
export const EXHAUSTION_HEADROOM = { min: 16n, max: 31n } as const;

/**
 * Which of a profile's seeds take a variation, from the seed's digits above the last. Seeds that
 * share a profile differ in `seed / 10`, so this spreads each variation evenly over its seeds and
 * draws nothing.
 */
function round(seed: number): number {
  return Math.floor(seed / 10);
}

/** What one seed's random run is: its profile and that profile's variations for this seed. */
export interface ProfilePlan {
  readonly seed: number;
  readonly profile: ImplementedProfileId | typeof CHOICE_PROFILE;
  /** The users also answer choices at random points of the device's work (`CHOICE_PROFILE`). */
  readonly userChoices: boolean;
  readonly devices: readonly DeviceId[];
  /** The fault types this run enables, by registry ID. `profileFaultSetup` builds them. */
  readonly faults: readonly ProfileFault[];
  readonly startSequence: StartSequence;
  /**
   * The run starts so near 2^63 that it must end in the `sequence-exhausted` hold, with every device
   * waiting and nothing lost (contract section 3). T186 then skips heal and settle.
   */
  readonly expectsSequenceExhausted: boolean;
  readonly chaosActions: number;
  readonly chaosWeights: Readonly<Record<ChaosActionKind, number>>;
  /**
   * The devices that send at the synthetic previous protocol version, version 0. One device in a
   * `mixed-version` run, none in any other.
   */
  readonly previousVersionDevices: readonly DeviceId[];
}

/**
 * Plans one seed's run. The profile defaults to the one the seed picks, and a caller may name
 * another, as `sim replay --profile` does.
 *
 * Variations: half of the `restore` seeds (odd `seed / 10`) also enable `restart-gap-collide`. One in
 * four `high-sequence` seeds (`seed / 10` ending in 3 modulo 4) start 16 to 31 sequences below
 * 2^63 - 1 and must end in `sequence-exhausted`. The others start at 2^53 - 3. A `mixed-version` seed
 * puts device A, B or C at version 0 by `seed / 10` modulo 3, so each device takes its turn.
 *
 * `CHOICE_PROFILE` is the profile the seed picks, with its faults and variations, and the users' choices
 * on top.
 */
export function planProfile(
  seed: number,
  profile: RandomProfileId = profileForSeed(seed),
): ProfilePlan {
  assertSeed(seed);
  const userChoices = profile === CHOICE_PROFILE;
  const spec = profileSpec(userChoices ? profileForSeed(seed) : profile);
  const faults: ProfileFault[] = [...spec.faults];
  let startSequence: StartSequence = { kind: "origin" };
  let expectsSequenceExhausted = false;
  if (spec.id === "restore" && round(seed) % 2 === 1) {
    faults.push({ id: "restart-gap-collide" });
  }
  if (spec.id === "high-sequence") {
    if (round(seed) % 4 === 3) {
      const span = EXHAUSTION_HEADROOM.max - EXHAUSTION_HEADROOM.min + 1n;
      const headroom = EXHAUSTION_HEADROOM.min + (BigInt(Math.floor(seed / 40)) % span);
      startSequence = { kind: "head", head: INT63_MAX - headroom };
      expectsSequenceExhausted = true;
    } else {
      startSequence = { kind: "head", head: HIGH_SEQUENCE_HEAD };
    }
  }
  const previousVersionDevices =
    spec.id === "mixed-version"
      ? [RANDOM_RUN_DEVICES[round(seed) % RANDOM_RUN_DEVICES.length] as DeviceId]
      : [];
  return {
    seed,
    profile: userChoices ? CHOICE_PROFILE : spec.id,
    userChoices,
    devices: RANDOM_RUN_DEVICES,
    previousVersionDevices,
    faults,
    startSequence,
    expectsSequenceExhausted,
    chaosActions: spec.chaosActions,
    chaosWeights: spec.chaosWeights,
  };
}

/** A run's fault setup, and the fault types its profile names that the catalogue lacks. */
export interface ProfileFaultSetup {
  /** Every catalogue type is registered, and only the profile's available types are enabled. */
  readonly setup: FaultSetup;
  /** IDs the profile enables that no catalogue entry builds yet, in the profile's order. */
  readonly unavailable: readonly string[];
}

/**
 * The fault setup of a planned run. Every type in the catalogue is registered, in catalogue order,
 * which changes nothing about a run while it stays disabled (SP-221). A type the profile enables is
 * built with the profile's options. A type the catalogue lacks is left out and reported.
 */
export function profileFaultSetup(
  plan: ProfilePlan,
  catalogue: FaultCatalogue = kernelFaultCatalogue(),
): ProfileFaultSetup {
  const wanted = new Map(plan.faults.map((fault) => [fault.id, fault]));
  const registrations: FaultRegistration[] = [];
  const enabled: string[] = [];
  for (const [id, factory] of catalogue) {
    const fault = wanted.get(id);
    const registration = factory(fault?.options);
    if (registration.id !== id) {
      throw new RangeError(`the catalogue entry ${id} builds fault ${registration.id}`);
    }
    registrations.push(registration);
    if (fault !== undefined) enabled.push(id);
  }
  const unavailable = plan.faults.map((fault) => fault.id).filter((id) => !catalogue.has(id));
  // The same setup as data, so a decision log rebuilds it (FR-112).
  const types = [...catalogue.keys()].map((id) => {
    const options = wanted.get(id)?.options;
    return options === undefined ? { id } : { id, options };
  });
  return { setup: { registrations, enabled, plan: { types, enabled } }, unavailable };
}

/**
 * The protocol versions of a planned run. A `mixed-version` run registers the synthetic version 0
 * with the server and on the wire, and its previous-version devices support version 0 alone, so
 * they send every request at it. Every other run uses the shipped version 1 and gets none.
 */
export function profileProtocol(plan: ProfilePlan): RunProtocol | undefined {
  if (plan.previousVersionDevices.length === 0) return undefined;
  return {
    registry: versionZeroRegistry(),
    wires: [VERSION_ZERO_WIRE],
    deviceVersions: Object.fromEntries(
      plan.previousVersionDevices.map((device) => [device, [VERSION_ZERO]]),
    ),
  };
}
