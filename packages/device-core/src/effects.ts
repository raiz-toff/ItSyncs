/**
 * The device machine's effects (machine-interface section 5.2) and the results they return.
 *
 * Every effect is plain data with an `id` and a `kind` (rule M2). Adding an effect kind to
 * `DeviceEffectBodies` fails compilation until its durability and its result are stated here.
 */
import type {
  ByteRange,
  CapabilitiesRequest,
  ContentHash,
  DeviceStoreSnapshot,
  DeviceTransaction,
  DurableEffectKind,
  HeldItem,
  IntentResult,
  LocalFileInfo,
  MergeInput,
  MergeResult,
  MissingItem,
  Response,
  SafeCount,
  SelectiveSyncRules,
  SequencedRequest,
  StatusDetail,
  TransferRequest,
  UserMessageCode,
  UserMessageDetail,
  ValidationResult,
  VaultIntent,
  VaultPath,
} from "@obsidockd/protocol";

/**
 * The one marker for behaviour a later task builds. Search for `notImplemented(` to find every
 * place that must be replaced. A marked path sends nothing, commits nothing, changes no file and
 * advances no cursor.
 */
export const NOT_IMPLEMENTED = "not-implemented";

export const UNBUILT_DEVICE_BEHAVIOURS = ["send-report"] as const;
export type UnbuiltDeviceBehaviour = (typeof UNBUILT_DEVICE_BEHAVIOURS)[number];

export interface NotImplemented {
  readonly marker: typeof NOT_IMPLEMENTED;
  readonly behaviour: UnbuiltDeviceBehaviour;
}

export function notImplemented(behaviour: UnbuiltDeviceBehaviour): NotImplemented {
  return { marker: NOT_IMPLEMENTED, behaviour };
}

/** `reply` is the reply timer of FR-145. */
export const DEVICE_TIMER_PURPOSES = ["periodic-pull", "retry", "reply"] as const;
export type DeviceTimerPurpose = (typeof DEVICE_TIMER_PURPOSES)[number];

export type HeldChoiceRequest =
  | { readonly scope: "one"; readonly item: HeldItem | MissingItem }
  | { readonly scope: "all-held"; readonly items: readonly HeldItem[] };

type NoFields = Readonly<Record<never, never>>;

/** The fields of each effect, beyond `id` and `kind`. */
export interface DeviceEffectBodies {
  "load-durable": NoFields;
  "read-capabilities": NoFields;
  "device-commit": { readonly transaction: DeviceTransaction };
  "stage-content": { readonly hash: ContentHash; readonly bytes: Uint8Array };
  "hash-content": { readonly bytes: Uint8Array };
  "vault-read": { readonly path: VaultPath };
  "vault-hash": { readonly path: VaultPath };
  "vault-list": NoFields;
  "read-staged": { readonly hash: ContentHash; readonly range: ByteRange | null };
  "vault-apply": { readonly intent: VaultIntent };
  /**
   * `replyTimeoutMs` (FR-145): the driver starts the `reply` timer for this effect as the request
   * leaves, replacing any still running, and its `timer` input names this effect's ID.
   */
  /**
   * `attach`: staged contents the driver may put inside the request as it leaves
   * (`PushRequest.contents`), read from the device's store with `readStaged`. The machine never
   * holds their bytes. A driver that attaches none, or a content that is no longer staged, costs
   * nothing but time: the server answers `content-missing` and the content is uploaded as before.
   */
  send: {
    readonly request: SequencedRequest;
    readonly replyTimeoutMs: SafeCount;
    readonly attach?: readonly ContentHash[];
  };
  /** `replyTimeoutMs` as for `send`, for this one chunk (FR-145). */
  transfer: { readonly request: TransferRequest; readonly replyTimeoutMs: SafeCount };
  /**
   * Ask the server for its capabilities (FR-094) on a connection of its own, with no token and no
   * counter: it is not a sequenced request. The answer arrives as a `capabilities` input, a
   * transport failure as `connection-lost`. `replyTimeoutMs` as for `send` (FR-145).
   */
  "send-capabilities": {
    readonly request: CapabilitiesRequest;
    readonly replyTimeoutMs: SafeCount;
  };
  merge: { readonly input: MergeInput };
  validate: { readonly path: VaultPath; readonly content: Uint8Array };
  "request-held-choice": { readonly request: HeldChoiceRequest };
  "report-status": {
    readonly state: "synced" | "syncing" | "offline" | "error";
    readonly detail: StatusDetail;
  };
  "notify-user": { readonly code: UserMessageCode; readonly detail: UserMessageDetail };
  "schedule-timer": { readonly purpose: DeviceTimerPurpose; readonly delayMs: SafeCount };
}

export type DeviceEffectKind = keyof DeviceEffectBodies;

/**
 * Whether each effect writes durable state. The type makes a wrong or missing entry a compile
 * error, because each value must agree with the protocol's list of durable kinds.
 */
export const DEVICE_EFFECT_DURABILITY: {
  readonly [K in DeviceEffectKind]: K extends DurableEffectKind ? true : false;
} = {
  "load-durable": false,
  "read-capabilities": false,
  "device-commit": true,
  "stage-content": true,
  "hash-content": false,
  "vault-read": false,
  "vault-hash": false,
  "vault-list": false,
  "read-staged": false,
  "vault-apply": true,
  send: false,
  transfer: false,
  "send-capabilities": false,
  merge: false,
  validate: false,
  "request-held-choice": false,
  "report-status": false,
  "notify-user": false,
  "schedule-timer": false,
};

export const DEVICE_EFFECT_KINDS = Object.keys(DEVICE_EFFECT_DURABILITY) as DeviceEffectKind[];

export function isDurableDeviceEffect(kind: DeviceEffectKind): boolean {
  return DEVICE_EFFECT_DURABILITY[kind];
}

/** An effect the machine has decided on, before it has an ID and a place in a step. */
/** The fields the machine fills in as an effect leaves, not when it is planned. */
type FilledOnLeaving = "replyTimeoutMs";

export type PlannedDeviceEffect = {
  readonly [K in DeviceEffectKind]: { readonly kind: K } & Omit<
    DeviceEffectBodies[K],
    FilledOnLeaving
  >;
}[DeviceEffectKind];

export type DeviceEffect = {
  readonly [K in DeviceEffectKind]: {
    readonly id: number;
    readonly kind: K;
  } & DeviceEffectBodies[K];
}[DeviceEffectKind];

export type DurableDeviceEffect = Extract<DeviceEffect, { readonly kind: DurableEffectKind }>;

/** What each effect returns to the machine. */
export interface DeviceEffectResults {
  "load-durable": DeviceStoreSnapshot | { readonly kind: "lost" };
  "read-capabilities": SelectiveSyncRules;
  "device-commit": null;
  "stage-content": null;
  "hash-content": ContentHash;
  "vault-read": Uint8Array | null;
  "vault-hash": ContentHash | null;
  "vault-list": readonly LocalFileInfo[];
  "read-staged": Uint8Array | null;
  "vault-apply": IntentResult;
  send: null;
  /** Null when the transport failed before a response arrived. */
  transfer: Response | null;
  "send-capabilities": null;
  merge: MergeResult;
  validate: ValidationResult;
  "request-held-choice": null;
  "report-status": null;
  "notify-user": null;
  "schedule-timer": null;
}

/** Compile-time proof that every effect kind states a result, and no result names an unknown kind. */
type Expect<T extends true> = T;
export type EveryEffectHasAResult = Expect<
  [Exclude<DeviceEffectKind, keyof DeviceEffectResults>] extends [never]
    ? [Exclude<keyof DeviceEffectResults, DeviceEffectKind>] extends [never]
      ? true
      : false
    : false
>;

export type DeviceEffectResult = {
  readonly [K in DeviceEffectKind]: {
    readonly effect: K;
    readonly value: DeviceEffectResults[K];
  };
}[DeviceEffectKind];
