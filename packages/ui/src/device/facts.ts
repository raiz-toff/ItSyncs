/**
 * What the device's screens are built from.
 *
 * `DeviceFacts.status`, `blocked`, `held`, `missing` and `exclusions` are what the device core
 * offers: its `report-status` effect and the lists in its store. Their types come from
 * `@obsidockd/protocol`, the types plugin, server and web UI share.
 *
 * Everything in `HostFacts` and `ItemExtra` is what the core does not offer today. Each is null
 * when it is not known, and then the text says less instead of guessing.
 *
 * The package never depends on the cores (constitution XII: UI code must not depend on the sync
 * core until the simulation and the fuzzer pass).
 */
import type {
  BlockedItem,
  HeldItem,
  LocalExclusion,
  MissingItem,
  StatusDetail,
} from "@obsidockd/protocol";
import type { Clock } from "../format.js";

export type CoreStatusState = "synced" | "syncing" | "offline" | "error";

export interface CoreStatus {
  readonly state: CoreStatusState;
  readonly detail: StatusDetail;
}

/**
 * The next steps the device core sends with an error (`device-core` `STATUS_NEXT_STEPS`). A test
 * compares this list with the core's source.
 */
export const NEXT_STEPS = [
  "update-app",
  "pair-again",
  "report-problem",
  "ask-owner-to-confirm-device",
  "wait-for-owner",
  "wait-and-retry",
  "resolve-blocked-items",
  "review-held-items",
  "review-missing-items",
  "check-server",
] as const;
export type NextStep = (typeof NEXT_STEPS)[number];

/** Why every file is compared. The core's status does not say it, nor that a check runs. */
export const FULL_CHECK_REASONS = [
  "first-sync",
  "away-long",
  "server-restored",
  "data-lost",
  "unknown",
] as const;
export type FullCheckReason = (typeof FULL_CHECK_REASONS)[number];

/** Why the server paused sync (machine-interface section 4). The core's status does not carry it. */
export const PAUSE_REASONS = [
  "restore-suspected",
  "wrong-volume",
  "journal-unusable",
  "rebuild-running",
  "sequence-exhausted",
  "plain-file-pending",
] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

/** What the server says instead of taking requests, where the host can tell. */
export const SERVER_SAYS = ["setup-first", "rate-limited"] as const;
export type ServerSays = (typeof SERVER_SAYS)[number];

/** What happened to a choice the user made. The core's lists do not say it. */
export type ChoiceProgress =
  /** Sent, with no answer yet. */
  | "working"
  /** The server could not be asked, so nothing was removed (FR-138). */
  | "not-confirmed"
  /** A full check is running. The choice is carried out after it (machine-interface 5.7). */
  | "after-check";

/** More about one item than the core's record holds. Each part is null when it is not known. */
export interface ItemExtra {
  /** The other path a name clashes with. */
  readonly collidesWith?: string | null;
  /** The server's reason code for a name it did not accept. */
  readonly rejectedReason?: string | null;
  /** What is in the way on this device. */
  readonly inTheWay?: string | null;
  readonly sizeBytes?: number | null;
  readonly choice?: ChoiceProgress | null;
}

/**
 * This device has no room, so the host runs no sync until there is some (the host's `DiskFull`). No
 * choice of the user is taken meanwhile, and "sync now" asks the host to try again.
 */
export interface DiskFullFacts {
  /** What had no room: the plugin's own data, the vault's folder, or both. */
  readonly sources: readonly ("store" | "vault")[];
  readonly sinceMs: number;
  /** The size of the largest file that did not fit. */
  readonly neededBytes: number | null;
  /** The host is finding out whether there is room now. */
  readonly trying: boolean;
}

/** What the host knows of one skipped folder. */
export interface FolderFacts {
  /** Files of the server in the folder that this device does not hold (the core's exclusions). */
  readonly notHere: number;
  /** Changes in the folder that this device recorded and has not sent yet. */
  readonly unsent: number;
  /** False when the vault has no folder of this name now. */
  readonly exists: boolean;
}

export interface HostFacts {
  readonly appName: string;
  readonly platform: "desktop" | "mobile";
  readonly serverName: string | null;
  readonly vaultName: string | null;
  readonly deviceName: string | null;
  readonly connectedAtMs: number | null;
  readonly softwareVersion: string | null;
  readonly protocolVersion: number | null;
  /** When the last pull that showed the newest state was answered. */
  readonly lastCheckedMs: number | null;
  readonly fullCheck: {
    readonly reason: FullCheckReason;
    readonly done: number | null;
    readonly total: number | null;
  } | null;
  readonly transfer: {
    readonly direction: "upload" | "download";
    readonly path: string;
    readonly percent: number;
  } | null;
  readonly pauseReason: PauseReason | null;
  /** The server answers, and takes nothing for this reason. */
  readonly serverSays: ServerSays | null;
  readonly diskFull: DiskFullFacts | null;
  readonly sizeLimitBytes: number | null;
  readonly skippedFolders: readonly string[];
  /** Keyed by the folders of `skippedFolders`. A folder that is not here is not known. */
  readonly folders: Readonly<Record<string, FolderFacts>>;
  readonly showStatusBar: boolean;
  /** Whether the mark may move when all work is done. On until the person turns it off. */
  readonly closingAnimation: boolean;
  /** The events the person has put away. The host keeps the list. */
  readonly dismissed: readonly string[];
  /** Keyed by `itemKey`. */
  readonly extras: Readonly<Record<string, ItemExtra>>;
}

export interface DeviceFacts {
  readonly clock: Clock;
  /** False before the vault is connected to a server. */
  readonly connected: boolean;
  /** Null until the core has reported a status. */
  readonly status: CoreStatus | null;
  readonly blocked: readonly BlockedItem[];
  readonly held: readonly HeldItem[];
  readonly missing: readonly MissingItem[];
  readonly exclusions: readonly LocalExclusion[];
  readonly host: HostFacts;
}

/** The core's path refusals (`device-core` `PATH_REFUSALS`). A test compares them with its source. */
export const PATH_REFUSALS = ["path-collision", "path-rejected", "not-representable"] as const;

/**
 * Why the core does not offer "Download again" for a missing file with no hold, or null when it does
 * (`device-core` `missingItemChoices`): the server refused the file's own move and no fix was
 * made, or the server holds the file where this device's rules skip it.
 */
export function whyNoDownload(
  item: MissingItem,
  facts: Pick<DeviceFacts, "blocked" | "exclusions">,
): "move-refused" | "excluded" | null {
  const refused = facts.blocked.some(
    (b) =>
      b.fileId === item.fileId &&
      b.operationId !== null &&
      b.targetPath === null &&
      (PATH_REFUSALS as readonly string[]).includes(b.reason),
  );
  if (refused) return "move-refused";
  const excluded = facts.exclusions.some((e) => e.fileId === item.fileId && e.kind === "excluded");
  return excluded ? "excluded" : null;
}

/** A name for one item, the same for as long as the item stands. */
export function itemKey(
  item:
    | { readonly list: "blocked"; readonly item: BlockedItem }
    | { readonly list: "held"; readonly item: HeldItem }
    | { readonly list: "missing"; readonly item: MissingItem }
    | { readonly list: "exclusion"; readonly item: LocalExclusion },
): string {
  switch (item.list) {
    case "blocked":
      return JSON.stringify(["blocked", item.item.fileId, item.item.path]);
    case "held":
      return JSON.stringify(["held", item.item.path]);
    case "missing":
      return JSON.stringify(["missing", item.item.fileId]);
    case "exclusion":
      return JSON.stringify(["exclusion", item.item.fileId]);
    default:
      return item satisfies never;
  }
}

/** The kinds of action the device's screens can ask for. */
export const DEVICE_ACTION_KINDS = [
  "open-panel",
  "sync-now",
  "connect",
  "update-plugin",
  "copy-details",
  "open-server-page",
  "open-file",
  "rename-file",
  "open-history",
  "ask-remove-copy",
  "ask-remove-all-copies",
  "compare",
  "dismiss",
  "close-notice",
  "close",
  "keep-both",
  "use-this-device",
  "use-server",
  "keep-copy-version",
  "keep-server-version",
  "show-conflicts",
  "open-both",
  "next-conflict",
  "previous-conflict",
  "about-status",
  "open-settings",
  "next-difference",
  "previous-difference",
  "pair-next",
  "pair-back",
  "pair-cancel",
  "pair-start",
  "pair-done",
  "pair-understand",
  "choose-folders",
  "add-folder",
  "skip-folder",
  "skip-folder-unsent",
  "remove-folder",
  "set-size-limit",
  "set-status-bar",
  "set-closing",
  "rename-device",
  "save-device-name",
  "ask-disconnect",
  "disconnect",
  "test-connection",
  "choose-keep-held",
  "choose-remove-held",
  "choose-remove-all-held",
  "choose-keep-all-held",
  "choose-keep-missing",
  "choose-download-again",
  "choose-download-all",
  "send-kept-copy",
  "show-shortcuts",
  "toggle-shortcuts",
  "next-row",
  "previous-row",
  "view-version",
  "compare-version",
  "ask-restore-version",
  "restore-version",
  "load-more",
] as const;
export type DeviceActionKind = (typeof DEVICE_ACTION_KINDS)[number];

/** A choice in the shape the device core takes (its `UserChoice` input). */
export type CoreChoice =
  | {
      readonly item: "held";
      readonly path: string;
      readonly choice: "keep" | "remove-local-copy";
    }
  | { readonly item: "all-held"; readonly choice: "keep" | "remove-local-copy" }
  | {
      readonly item: "missing";
      readonly file: string;
      readonly choice: "keep" | "download-again";
    }
  /** The copy of a file the server deleted, kept here and not sent (the core's `KeptCopy`). */
  | { readonly item: "kept-copy"; readonly path: string; readonly choice: "keep" | "send" };

/**
 * The choices one action hands to the core. The core has one choice for every old copy, and none for
 * every missing file, so "Download all" is one choice for each file that no delete waits for.
 */
export function coreChoices(
  action: { readonly kind: string; readonly target?: string },
  facts: Pick<DeviceFacts, "missing" | "blocked" | "exclusions">,
): readonly CoreChoice[] {
  if (action.kind === "choose-download-all") {
    return facts.missing
      .filter((item) => item.holdId === null && whyNoDownload(item, facts) === null)
      .map((item) => ({ item: "missing", file: item.fileId, choice: "download-again" }));
  }
  const choice = coreChoice(action);
  return choice === null ? [] : [choice];
}

/**
 * The choice an action hands to the core, or null when the action is the host's own. Nothing here
 * can name a delete or a move: the core has no such choice (FR-134).
 */
export function coreChoice(action: {
  readonly kind: string;
  readonly target?: string;
}): CoreChoice | null {
  const target = action.target ?? "";
  switch (action.kind) {
    case "choose-keep-held":
      return { item: "held", path: target, choice: "keep" };
    case "choose-remove-held":
      return { item: "held", path: target, choice: "remove-local-copy" };
    case "choose-keep-all-held":
      return { item: "all-held", choice: "keep" };
    case "choose-remove-all-held":
      return { item: "all-held", choice: "remove-local-copy" };
    case "choose-keep-missing":
      return { item: "missing", file: target, choice: "keep" };
    case "choose-download-again":
      return { item: "missing", file: target, choice: "download-again" };
    case "send-kept-copy":
      return { item: "kept-copy", path: target, choice: "send" };
    default:
      return null;
  }
}
