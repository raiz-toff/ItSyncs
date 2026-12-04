/**
 * The server machine's effects (machine-interface section 4.2) and the results they return.
 *
 * Every effect is plain data with an `id`, a `kind` and the `lane` it runs in (rules M2 and M3).
 * Adding an effect kind to `ServerEffectBodies` fails compilation until its durability and its
 * result are stated here.
 */
import type {
  CapabilitiesResponse,
  DeviceId,
  DurableEffectKind,
  Hint,
  HoldId,
  LineageId,
  Response,
  SafeCount,
  Seq,
  ValidationResult,
  VaultId,
  VaultPath,
} from "@obsidockd/protocol";
import type {
  AuthPort,
  BootFacts,
  ChunkResult,
  CommitReceipt,
  CommitTransaction,
  ContentRange,
  DeleteRequest,
  DeviceStateFacts,
  DiskChangeBatch,
  DiskFinding,
  ManifestFacts,
  ManifestQuery,
  OpenUpload,
  OpFacts,
  OpFactsQuery,
  OwnerAlert,
  PageFacts,
  PageQuery,
  PlainFileResult,
  PlainFileStep,
  PutChunk,
  RecordedOutcome,
  RequestFacts,
  RequestFactsQuery,
  ServedState,
  StartupReport,
  StateAtPage,
  StateAtQuery,
  StoreContent,
  StoredResult,
  UploadStatus,
} from "./ports/index.js";

/**
 * The one marker for behaviour a later task builds. Search for `notImplemented(` to find every
 * place that must be replaced. A marked path acknowledges nothing, commits nothing and advances
 * no cursor.
 */
export const NOT_IMPLEMENTED = "not-implemented";

export const UNBUILT_SERVER_BEHAVIOURS = [
  /** A new epoch, or a pending accept, on a server with no vault to carry its commit. */
  "epoch-without-vault",
  "secret-missing",
  "owner-action",
] as const;
export type UnbuiltServerBehaviour = (typeof UNBUILT_SERVER_BEHAVIOURS)[number];

export interface NotImplemented {
  readonly marker: typeof NOT_IMPLEMENTED;
  readonly behaviour: UnbuiltServerBehaviour;
}

export function notImplemented(behaviour: UnbuiltServerBehaviour): NotImplemented {
  return { marker: NOT_IMPLEMENTED, behaviour };
}

/** Identifies one client connection. The driver assigns it. */
export type ConnectionId = string;

/** The write lane, or one transfer's own lane (rule M3). */
export type ServerLaneId = "write" | `transfer:${number}`;

export const SERVER_TIMER_PURPOSES = ["device-state", "retention", "plain-file-retry"] as const;
export type ServerTimerPurpose = (typeof SERVER_TIMER_PURPOSES)[number];

/**
 * Why the machine refused an owner action or a web or API change. A refusal commits no revision,
 * though a refused "Use the disk version" may record why its finding is unusable (FR-139).
 */
export type ActionRefusalReason =
  | typeof NOT_IMPLEMENTED
  | "server-held"
  /**
   * Confirm restore or adopt a volume ends a hold that is not in force. `detail` names the hold in
   * force, or `none`.
   */
  | "not-held"
  | "base-required"
  /** A whole-vault restore named no head the owner saw (FR-126, decision V). */
  | "head-required"
  /** A create or edit carried no content, or a move no target path. */
  | "content-required"
  /** The action names no vault, or no hold, file or finding. */
  | "target-required"
  /** No hold, revision or finding of the vault has the name the action gave. */
  | "unknown-target"
  /** The hold is no longer `pending`, so the decision was already made (section 4.5). */
  | "not-pending"
  /** The finding has ended, or was already used. */
  | "finding-not-open"
  /** "Use the disk version" cannot use this finding. `detail` gives the reason (FR-139). */
  | "finding-unusable"
  /** The content the action needs is no longer held. */
  | "content-unavailable"
  /** The decision table answered an outcome that commits nothing. `detail` names it. */
  | "not-committed"
  /** No conflict-copy path was free, so the content stays as it stands (FR-133). */
  | "copy-path-exhausted"
  /** Three commits in a row found the facts changed (FR-124). */
  | "commit-recheck-exhausted"
  /** The vault has no sequence left to assign (rule N6). */
  | "sequence-exhausted"
  /** The entry could not be encoded for every supported version. */
  | "not-representable"
  /**
   * The server-generated operation ID already has a record whose frozen fields differ, so the
   * record stays as it is (FR-023).
   */
  | "operation-id-reused"
  /** A restore or undo job of the vault is unfinished, and only one runs per vault (section 4.7). */
  | "job-running"
  /** The undo point's position is no longer in the current history, so it stays (FR-128). */
  | "not-in-history"
  /** An unfinished restore or undo job depends on the undo point, so it stays (FR-129). */
  | "undo-point-in-use";

export interface ActionRefusal {
  readonly kind: "refused";
  readonly reason: ActionRefusalReason;
  readonly detail?: string;
}

/** What an owner action or a web or API change did, when the machine carried it out. */
export interface ActionDone {
  readonly kind: "done";
  /** The decision table's outcome, or null for an action that decides nothing, like Decide later. */
  readonly outcome: RecordedOutcome | null;
  readonly result: StoredResult;
}

export type ActionResult = ActionRefusal | ActionDone;

/** What a `send` effect delivers. */
export type OutboundMessage =
  | {
      readonly to: "connection";
      readonly connection: ConnectionId;
      readonly response: Response;
    }
  | { readonly to: "live-update"; readonly connection: ConnectionId; readonly hint: Hint }
  /** The answer to a capabilities request, which has its own shape (wire-protocol section 7). */
  | {
      readonly to: "capabilities";
      readonly connection: ConnectionId;
      readonly capabilities: CapabilitiesResponse;
    }
  /** The typed answer to an owner action or a web or API change. */
  | { readonly to: "initiator"; readonly correlation: string; readonly result: ActionResult };

type NoFields = Readonly<Record<never, never>>;

/** The fields of each effect, beyond `id`, `kind` and `lane`. */
export interface ServerEffectBodies {
  "load-boot": NoFields;
  "startup-check": NoFields;
  "read-pending": { readonly vault: VaultId };
  "disk-check": { readonly vault: VaultId };
  "consult-disk-guard": { readonly batch: DiskChangeBatch };
  authenticate: { readonly token: string; readonly vault: VaultId };
  "read-request-facts": { readonly query: RequestFactsQuery };
  "read-op-facts": { readonly query: OpFactsQuery };
  "read-page": { readonly query: PageQuery };
  "read-manifest": { readonly query: ManifestQuery };
  "read-state-at": { readonly query: StateAtQuery };
  /** Every device of the vault with its lag, and the vault's retention floor (FR-106). */
  "read-device-states": { readonly vault: VaultId };
  "read-content": { readonly range: ContentRange };
  "consult-guard": { readonly request: DeleteRequest };
  /**
   * Table M rows 3 and 4 (FR-029). `mergeability` asks whether F's file type is opaque, before the
   * merged bytes are needed. `content` asks the validator about the merged bytes.
   */
  "validate-merge":
    | { readonly check: "mergeability"; readonly path: VaultPath }
    | { readonly check: "content"; readonly path: VaultPath; readonly content: Uint8Array };
  "open-upload": { readonly command: OpenUpload };
  "put-chunk": { readonly command: PutChunk };
  "store-content": { readonly command: StoreContent };
  commit: { readonly transaction: CommitTransaction };
  "apply-plain-file": { readonly step: PlainFileStep };
  "bind-lineage": { readonly device: DeviceId; readonly lineage: LineageId };
  "record-evidence": { readonly served: ServedState };
  "accept-journal": { readonly served: ServedState };
  "adopt-volume": NoFields;
  "run-retention": { readonly vault: VaultId };
  send: { readonly message: OutboundMessage };
  alert: { readonly alert: OwnerAlert };
  "schedule-timer": { readonly purpose: ServerTimerPurpose; readonly delayMs: SafeCount };
}

export type ServerEffectKind = keyof ServerEffectBodies;

/**
 * Whether each effect writes durable state. The type makes a wrong or missing entry a compile
 * error, because each value must agree with the protocol's list of durable kinds.
 */
export const SERVER_EFFECT_DURABILITY: {
  readonly [K in ServerEffectKind]: K extends DurableEffectKind ? true : false;
} = {
  "load-boot": false,
  "startup-check": false,
  "read-pending": false,
  "disk-check": false,
  "consult-disk-guard": false,
  authenticate: false,
  "read-request-facts": false,
  "read-op-facts": false,
  "read-page": false,
  "read-manifest": false,
  "read-state-at": false,
  "read-device-states": false,
  "read-content": false,
  "consult-guard": false,
  "validate-merge": false,
  "open-upload": true,
  "put-chunk": true,
  "store-content": true,
  commit: true,
  "apply-plain-file": true,
  "bind-lineage": true,
  "record-evidence": true,
  "accept-journal": true,
  "adopt-volume": true,
  "run-retention": true,
  send: false,
  alert: false,
  "schedule-timer": false,
};

export const SERVER_EFFECT_KINDS = Object.keys(SERVER_EFFECT_DURABILITY) as ServerEffectKind[];

export function isDurableServerEffect(kind: ServerEffectKind): boolean {
  return SERVER_EFFECT_DURABILITY[kind];
}

/** An effect the machine has decided on, before it has an ID and a place in a step. */
export type PlannedServerEffect = {
  readonly [K in ServerEffectKind]: { readonly kind: K } & ServerEffectBodies[K];
}[ServerEffectKind];

export type ServerEffect = {
  readonly [K in ServerEffectKind]: {
    readonly id: number;
    readonly kind: K;
    readonly lane: ServerLaneId;
  } & ServerEffectBodies[K];
}[ServerEffectKind];

export type DurableServerEffect = Extract<ServerEffect, { readonly kind: DurableEffectKind }>;

/** What each effect returns to the machine. */
export interface ServerEffectResults {
  "load-boot": BootFacts;
  "startup-check": StartupReport;
  "read-pending": readonly PlainFileStep[];
  "disk-check": readonly DiskFinding[];
  "consult-disk-guard": { readonly kind: "apply" } | { readonly kind: "hold" };
  authenticate: Awaited<ReturnType<AuthPort["authenticate"]>>;
  "read-request-facts": { readonly facts: RequestFacts; readonly floor: Seq };
  "read-op-facts": { readonly facts: OpFacts; readonly floor: Seq };
  "read-page": PageFacts;
  "read-manifest": ManifestFacts;
  "read-state-at": StateAtPage;
  "read-device-states": { readonly states: readonly DeviceStateFacts[]; readonly floor: Seq };
  "read-content": Uint8Array;
  "consult-guard": { readonly kind: "apply" } | { readonly kind: "hold"; readonly holdId: HoldId };
  /** `mergeable` or `opaque` for a `mergeability` check, else the validator's answer. */
  "validate-merge": ValidationResult | "mergeable" | "opaque";
  "open-upload": UploadStatus;
  "put-chunk": ChunkResult;
  "store-content": null;
  commit: CommitReceipt | "precondition-failed" | "content-gone";
  "apply-plain-file": PlainFileResult;
  "bind-lineage": null;
  "record-evidence": null;
  "accept-journal": null;
  "adopt-volume": null;
  "run-retention": null;
  send: null;
  alert: null;
  "schedule-timer": null;
}

/** Compile-time proof that every effect kind states a result, and no result names an unknown kind. */
type Expect<T extends true> = T;
export type EveryEffectHasAResult = Expect<
  [Exclude<ServerEffectKind, keyof ServerEffectResults>] extends [never]
    ? [Exclude<keyof ServerEffectResults, ServerEffectKind>] extends [never]
      ? true
      : false
    : false
>;

export type ServerEffectResult = {
  readonly [K in ServerEffectKind]: {
    readonly effect: K;
    readonly value: ServerEffectResults[K];
  };
}[ServerEffectKind];
