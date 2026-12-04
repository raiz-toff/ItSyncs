/**
 * What the server's screens are built from.
 *
 * The types named after `server-core` ones have the same shape, written again here: the interface
 * never depends on the sync core until the simulation and the fuzzer pass (constitution XII). Tests
 * compare the lists with the core's source.
 *
 * Everything the core does not offer is null when it is not known, and then the text says less
 * instead of guessing.
 */
import type { RejectionCode } from "@obsidockd/protocol";
import type { Clock } from "@obsidockd/ui";

/** `server-core` `SyncHoldReason`. */
export const HOLD_REASONS = [
  "restore-suspected",
  "wrong-volume",
  "journal-unusable",
  "rebuild-running",
  "sequence-exhausted",
] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];

/** `server-core` `DeviceFlag`. */
export type DeviceFlag = "behind" | "beyond-retention";

/** `server-core` `DeviceState`: what its `DeviceStateView` gives for one device (FR-105). */
export interface DeviceStateFacts {
  readonly device: string;
  readonly vault: string;
  readonly lag: number | null;
  readonly report: {
    readonly queueLength: number;
    readonly blockedCount: number;
    readonly heldCount: number;
    readonly missingCount: number;
    readonly lastErrorCode: string | null;
    readonly protocolVersion: number;
    readonly softwareVersion: string;
  } | null;
  readonly lastRejection: RejectionCode | null;
  readonly lastContactAt: number | null;
  readonly flags: readonly DeviceFlag[];
}

export type DeviceKind = "phone" | "tablet" | "laptop" | "desktop";

export interface DeviceFacts {
  readonly state: DeviceStateFacts;
  /** From the account tables. Null: the device has no name yet. */
  readonly name: string | null;
  readonly kind: DeviceKind | null;
  readonly vaultName: string;
  readonly connectedAt: number | null;
  /** Whether the device waits for the owner after a restore. Null when it is not known. */
  readonly suspended: boolean | null;
  /** What the device said it is when it paired, such as "windows". Left out: not told. */
  readonly platform?: string | null;
  /** The plugin's version when it paired. Its last report tells a newer one. */
  readonly pluginVersion?: string | null;
  /** This is the older entry of a device that was connected again, under this name. */
  readonly connectedAgainAs?: string | null;
}

/** `server-core` `OwnerAlert` kinds. */
export const ALERT_KINDS = [
  "quota",
  "plain-file-failure",
  "restore-suspected",
  "unverified-value",
  "superseded-lineage",
  "lineage-replaced",
  "sequence-exhausted",
  "wrong-volume",
  "journal-unusable",
  "commit-recheck-exhausted",
  "disk-changes-held",
  "conflict-copy-paths-exhausted",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

/** What the server app tells by itself, which no alert of the core names. */
export const APP_ALERT_KINDS = [
  "password-reset",
  "authenticator-on",
  "authenticator-replaced",
  "authenticator-off",
  "passkey-added",
  "passkey-removed",
  "passkey-refused",
] as const;
export type AppAlertKind = (typeof APP_ALERT_KINDS)[number];

export interface AlertFacts {
  readonly id: string;
  /** A kind of `ALERT_KINDS`, or one this version does not know. */
  readonly kind: string;
  readonly vaultName: string | null;
  readonly deviceName: string | null;
  readonly path: string | null;
  readonly cause: string | null;
  readonly edited: number | null;
  readonly created: number | null;
  /** When the host received it. An alert has no time of its own. */
  readonly receivedAt: number;
}

/** `server-core` `DeleteHoldState`. */
export const DELETE_HOLD_STATES = ["pending", "accepted", "accepted-stale", "restored"] as const;
export type DeleteHoldState = (typeof DELETE_HOLD_STATES)[number];

export interface DeleteHoldFacts {
  readonly holdId: string;
  readonly state: DeleteHoldState;
  readonly deviceId: string;
  readonly deviceName: string | null;
  readonly vaultName: string;
  /** The hold names a file, not a path. Null when the host did not find it. */
  readonly path: string | null;
  /** When it was asked. The record has no time. */
  readonly askedAt: number | null;
}

export interface HoldWork {
  readonly decision: "accept" | "restore";
  readonly done: number;
  readonly total: number;
}

/** `server-core` `DiskFindingCategory`. */
export const FINDING_CATEGORIES = [
  "genuine-edit",
  "new-file",
  "restored-old-copy",
  "missing",
  "unreadable",
  "emptied",
  "symlink",
  "canonical-collision",
] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];

/** `server-core` `DiskFindingState`. */
export const FINDING_STATES = ["held", "flagged", "applied", "resolved"] as const;
export type FindingState = (typeof FINDING_STATES)[number];

export interface FindingFacts {
  readonly findingId: string;
  readonly category: FindingCategory;
  readonly state: FindingState;
  readonly path: string;
  readonly vaultName: string;
  readonly unavailableReason: string | null;
  readonly foundAt: number;
}

export interface VaultFacts {
  readonly id: string;
  readonly name: string;
  readonly files: number | null;
  readonly bytesUsed: number | null;
  readonly bytesLimit: number | null;
  readonly historyDays: number | null;
  readonly lastChangeAt: number | null;
  /** The vault is closed while a file change is unfinished (`plain-file-pending`). */
  readonly closed: boolean;
  readonly devices: number;
  readonly devicesBehind: number;
  readonly deletesWaiting: number;
}

export type CheckResult = "ok" | "attention" | "stopped" | "not-checked";

/** One thing the host checks by itself. The core offers only the phase and the hold. */
export interface HealthCheckFacts {
  readonly id: "disk-space" | "last-backup" | "https" | "clock";
  readonly result: CheckResult;
  /** What was found, in words the host has. Null when there is nothing to add. */
  readonly found: string | null;
}

export interface ServerFacts {
  readonly clock: Clock;
  readonly appName: string;
  readonly phase: "starting" | "held" | "serving";
  readonly hold: { readonly reason: HoldReason; readonly startedAt: number } | null;
  /** Devices paired before a restore wait for the owner (`ServerMeta.devicesSuspendedSince`). */
  readonly devicesWait: boolean;
  readonly vaults: readonly VaultFacts[];
  readonly devices: readonly DeviceFacts[];
  readonly alerts: readonly AlertFacts[];
  readonly holds: readonly DeleteHoldFacts[];
  /** Decisions being carried out, one file at a time. Keyed by `deleteGroupKey`. */
  readonly holdWork: Readonly<Record<string, HoldWork>>;
  readonly findings: readonly FindingFacts[];
  readonly checks: readonly HealthCheckFacts[];
  /** More than one person has an account. Then the pages say what an admin can read. */
  readonly severalUsers: boolean;
}

/** `server-core` `OWNER_ACTION_KINDS`: what the core can be asked. */
export const OWNER_ACTIONS = [
  "accept-hold",
  "restore-hold",
  "decide-later",
  "confirm-restore",
  "adopt-volume",
  "confirm-device-list",
  "restore-file",
  "restore-vault",
  "undo-vault-restore",
  "delete-undo-point",
  "use-disk-version",
  "use-disk-version-all",
] as const;

/** What the pages ask of the host. */
export const PAGE_ACTIONS = [
  "go-devices",
  "go-decisions",
  "go-vaults",
  "go-alerts",
  "go-history",
  "go-recovery-steps",
  "go-banner",
  "ask-accept-hold",
  "select-hold",
  "select-all-holds",
  "clear-selection",
  "restore-selected",
  "ask-accept-selected",
  "accept-selected",
  "ask-confirm-restore",
  "ask-adopt-volume",
  "ask-confirm-device-list",
  "ask-use-disk-version-all",
  "ask-remove-device",
  "remove-device",
  "rename-device",
  "add-device",
  "new-code",
  "copy-link",
  "show-code",
  "pairing-done",
  "add-vault",
  "export-vault",
  "dismiss-alert",
  "dismiss-all-alerts",
  "show-shortcuts",
  "toggle-shortcuts",
  "next-row",
  "previous-row",
  "find-file",
  "choose-file",
  "go-health",
  "reload",
  "sign-in",
  "close",
  "web-delete",
  "setup-continue",
  "copy-command",
] as const;

export const ADMIN_ACTION_KINDS: readonly string[] = [...OWNER_ACTIONS, ...PAGE_ACTIONS];
