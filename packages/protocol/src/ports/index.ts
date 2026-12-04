/**
 * The Table H interfaces that the device uses, or that both sides use (table-h-interfaces
 * sections 1 to 3, 5, 9 to 11, 14 and 15). Server-only interfaces live in `server-core`.
 *
 * Methods may return a value or a promise. The kernel's doubles return plain values, and real
 * drivers await the result.
 */
import type {
  AuthTag,
  CanonicalKey,
  ContentHash,
  FileId,
  OperationId,
  RevisionId,
  VaultPath,
} from "../ids.js";
import type { ByteSize, SafeCount } from "../numbers.js";
import type {
  BlockedItem,
  BlockedKey,
  ExpectedContent,
  GroupMoveStep,
  HeldItem,
  LocalExclusion,
  MissingItem,
  VaultIntent,
} from "./device-items.js";
import type { Binding, DeviceSyncState, QueueItem, StagedContent } from "./device-sync-state.js";

export * from "./device-items.js";
export * from "./device-sync-state.js";

export type MaybePromise<T> = T | Promise<T>;

/** Table H, path check and canonical key. Every method is pure and deterministic. */
export interface PathPolicy {
  /** Includes vault-escape rejection. */
  check(path: VaultPath): { ok: true } | { ok: false; reason: string };
  canonicalKey(path: VaultPath): CanonicalKey;
  sameKey(a: VaultPath, b: VaultPath): boolean;
  /**
   * True exactly when `ancestor` has the key of a folder above `descendant`, one of its parts before a
   * `/`. So it is false for equal paths, and transitive.
   */
  isAncestor(ancestor: VaultPath, descendant: VaultPath): boolean;
  inSyncedSet(path: VaultPath): boolean;
}

/**
 * The server asks for attempts 0 to 15 and uses the first free candidate. Attempts 0 to 7 stay in
 * the original's directory, 8 to 14 climb to successive ancestors, and 15 is the vault root.
 */
export interface ConflictCopyPathPolicy {
  candidate(original: VaultPath, copyRevision: RevisionId, attempt: number): VaultPath;
}

export interface MergeInput {
  path: VaultPath;
  base: Uint8Array;
  device: Uint8Array;
  server: Uint8Array;
}

export type MergeResult =
  | { kind: "merged"; content: Uint8Array }
  | { kind: "conflict"; reason: string };

export type ValidationResult = { kind: "accepted" } | { kind: "rejected"; reason: string };

/** Replaceable. The cores depend only on this interface. */
export interface MergePolicy {
  readonly id: string;
  mergeability(path: VaultPath): "mergeable" | "opaque";
  merge(input: MergeInput): MaybePromise<MergeResult>;
  validate(input: { path: VaultPath; content: Uint8Array }): MaybePromise<ValidationResult>;
}

export type HeldItemChoice = "keep" | "remove-local-copy";
export type MissingItemChoice = "keep" | "download-again";

/** No choice ever sends a delete or move to the server (FR-118, FR-134). */
export interface HeldItemChoices {
  requestChoice(item: HeldItem | MissingItem): void;
  /** One action covering all held items (FR-118). */
  requestBulkChoice(items: readonly HeldItem[]): void;
}

/** The secret and its generation stay inside the port (rule A1). */
export interface CryptoPort {
  hash(bytes: Uint8Array): Uint8Array;
  tag(domain: string, fields: readonly Uint8Array[]): AuthTag;
  verify(domain: string, fields: readonly Uint8Array[], tag: AuthTag): boolean;
  generation(): number;
}

export interface DeviceIdentityPort {
  /** Stored outside the vault (FR-064). */
  token(): MaybePromise<string | null>;
}

export interface ByteRange {
  readonly offset: ByteSize;
  readonly length: ByteSize;
}

/** Everything a device store holds, read at start. */
export interface DeviceStoreSnapshot {
  readonly state: DeviceSyncState;
  readonly bindings: readonly Binding[];
  readonly queue: readonly QueueItem[];
  readonly staged: readonly StagedContent[];
  readonly blocked: readonly BlockedItem[];
  readonly held: readonly HeldItem[];
  readonly missing: readonly MissingItem[];
  readonly exclusions: readonly LocalExclusion[];
  readonly intents: readonly VaultIntent[];
}

/** One step of a `group-move`, by its place in the intent's list. */
export interface IntentStepRow {
  readonly intentId: SafeCount;
  readonly index: SafeCount;
  readonly step: GroupMoveStep;
}

/** One atomic local step. A crash leaves all of it or none of it. */
export interface DeviceTransaction {
  readonly state?: DeviceSyncState;
  /**
   * Only with a `state` whose `coldStart` is not null. The store keeps the first this many decided
   * offers it holds, and `state.coldStart.decidedOffers` holds only the ones after them, so a
   * reconcile of many files never writes a decision twice. Absent: the state's list is the whole list.
   */
  readonly keepDecided?: SafeCount;
  readonly putBindings?: readonly Binding[];
  readonly removeBindings?: readonly FileId[];
  readonly putQueue?: readonly QueueItem[];
  readonly removeQueue?: readonly OperationId[];
  readonly dropStaged?: readonly ContentHash[];
  readonly putBlocked?: readonly BlockedItem[];
  readonly removeBlocked?: readonly BlockedKey[];
  readonly putHeld?: readonly HeldItem[];
  readonly removeHeld?: readonly VaultPath[];
  readonly putMissing?: readonly MissingItem[];
  readonly removeMissing?: readonly FileId[];
  readonly putExclusions?: readonly LocalExclusion[];
  readonly removeExclusions?: readonly FileId[];
  readonly putIntents?: readonly VaultIntent[];
  readonly removeIntents?: readonly SafeCount[];
  /**
   * Intents of `putIntents` that keep the steps the store holds for them, but those in `putSteps`.
   * Each is put with an empty `steps`. Absent: an intent is put with all its steps.
   */
  readonly keepSteps?: readonly SafeCount[];
  /** Steps that changed, of intents that keep theirs. Every index is one the store holds. */
  readonly putSteps?: readonly IntentStepRow[];
}

export interface DeviceStore {
  load(): MaybePromise<DeviceStoreSnapshot | { kind: "lost" }>;
  /** Atomic and durable. */
  commit(transaction: DeviceTransaction): MaybePromise<void>;
  /** The core computes the hash through `ContentHasher`. */
  stage(hash: ContentHash, bytes: Uint8Array): MaybePromise<void>;
  readStaged(hash: ContentHash, range?: ByteRange): MaybePromise<Uint8Array | null>;
}

export type IntentResult =
  | { kind: "applied" }
  /** The file already held the end state, so nothing changed. */
  | { kind: "already-applied" }
  /** The path no longer holds the expected content. Nothing was written. */
  | { kind: "expectation-failed"; found: ExpectedContent }
  | { kind: "failed"; cause: "io" };

export interface LocalFileInfo {
  readonly path: VaultPath;
  readonly size: ByteSize;
  /** Arrives as data the core ignores, so a device clock cannot affect an outcome (FR-008). */
  readonly modifiedMs: number;
}

/**
 * A real vault event as the platform reports it. It names paths and an ignored modification time,
 * and nothing else: a real file system event carries no intent identifier, so the core can never
 * recognise its own change by an ID (FR-130).
 */
export type VaultEvent =
  | {
      readonly kind: "create" | "modify" | "delete";
      readonly path: VaultPath;
      readonly modifiedMs: number;
    }
  | {
      readonly kind: "rename";
      readonly path: VaultPath;
      readonly toPath: VaultPath;
      readonly modifiedMs: number;
    };

export interface LocalVault {
  read(path: VaultPath): MaybePromise<Uint8Array | null>;
  hash(path: VaultPath): MaybePromise<ContentHash | null>;
  /** Idempotent. Checks `expectedSource` and `expectedTarget`. */
  applyIntent(intent: VaultIntent): MaybePromise<IntentResult>;
  list(): MaybePromise<readonly LocalFileInfo[]>;
}

export interface ContentHasher {
  /** The `hash-content` effect: the SHA-256 of exactly the given bytes (FR-136). */
  hash(bytes: Uint8Array): MaybePromise<ContentHash>;
}

/** Selective-sync rules are data, so the core can evaluate them as they change. */
export interface SelectiveSyncRules {
  /** Folders whose files are not synced on this device. */
  readonly excludedFolders: readonly VaultPath[];
}

/** Pure: the same arguments always give the same answer. */
export interface DeviceCapabilities {
  canRepresent(path: VaultPath): boolean;
  fitsOnDevice(size: number): boolean;
  inSelectiveSync(rules: SelectiveSyncRules, path: VaultPath): boolean;
}

export interface DeviceCapabilitiesSource {
  /** Read through the `read-capabilities` effect. Returns the rules current at the call. */
  selectiveSyncRules(): MaybePromise<SelectiveSyncRules>;
}

/** The cores emit codes, never user-facing text (Principle X). */
export type UserMessageCode = string;

export interface StatusDetail {
  readonly queueLength: SafeCount;
  readonly blockedCount: SafeCount;
  readonly heldCount: SafeCount;
  readonly missingCount: SafeCount;
  readonly lastErrorCode: string | null;
  /** What the user should do, for the `error` state (FR-107). */
  readonly nextStep: UserMessageCode | null;
}

export interface UserMessageDetail {
  readonly path: VaultPath | null;
  readonly file: FileId | null;
  readonly reason: string | null;
}

/** Receives every status and notification once, in order, and never throws into the core. */
export interface StatusSink {
  status(state: "synced" | "syncing" | "offline" | "error", detail: StatusDetail): void;
  notify(code: UserMessageCode, detail: UserMessageDetail): void;
}
