/** Invented facts for the preview page and the tests. Nothing here is product code. */
import type {
  BlockedItem,
  BlockedReason,
  ContentHash,
  EpochId,
  FileId,
  HeldItem,
  HoldId,
  LocalExclusion,
  MissingItem,
  OperationId,
  SafeCount,
  VaultPath,
} from "@obsidockd/protocol";
import { PRODUCT_NAME } from "@obsidockd/protocol";
import type { ActivityEvent } from "../device/activity.js";
import type { CoreStatus, CoreStatusState, DeviceFacts, HostFacts } from "../device/facts.js";
import type { PairingFacts } from "../device/pairing.js";
import type { Clock } from "../format.js";
import type { HistoryEntryFacts, HistoryFacts } from "../history.js";

/** 29 Nov 2026, 14:10 where the person is, one hour east of UTC. */
export const FAKE_CLOCK: Clock = { nowMs: Date.UTC(2026, 10, 29, 13, 10), offsetMinutes: 60 };
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const ago = (ms: number): number => FAKE_CLOCK.nowMs - ms;

const n = (value: number): SafeCount => value as SafeCount;

export interface FakeDetail {
  readonly queueLength?: number;
  readonly blockedCount?: number;
  readonly heldCount?: number;
  readonly missingCount?: number;
  readonly lastErrorCode?: string | null;
  readonly nextStep?: string | null;
}

export function fakeStatus(state: CoreStatusState, detail: FakeDetail = {}): CoreStatus {
  return {
    state,
    detail: {
      queueLength: n(detail.queueLength ?? 0),
      blockedCount: n(detail.blockedCount ?? 0),
      heldCount: n(detail.heldCount ?? 0),
      missingCount: n(detail.missingCount ?? 0),
      lastErrorCode: detail.lastErrorCode ?? null,
      nextStep: detail.nextStep ?? null,
    },
  };
}

export const FAKE_HOST: HostFacts = {
  appName: PRODUCT_NAME,
  platform: "desktop",
  serverName: "home.example.net",
  vaultName: "Family",
  deviceName: "Laptop",
  connectedAtMs: ago(26 * DAY),
  softwareVersion: "0.1.0",
  protocolVersion: 1,
  lastCheckedMs: ago(2 * MINUTE),
  fullCheck: null,
  transfer: null,
  pauseReason: null,
  serverSays: null,
  diskFull: null,
  sizeLimitBytes: 200_000_000,
  skippedFolders: ["archive"],
  folders: { archive: { notHere: 1_204, unsent: 0, exists: true } },
  showStatusBar: true,
  closingAnimation: true,
  dismissed: [],
  extras: {},
};

export function fakeFacts(
  over: Partial<Omit<DeviceFacts, "host">> & { readonly host?: Partial<HostFacts> } = {},
): DeviceFacts {
  return {
    clock: FAKE_CLOCK,
    connected: true,
    status: fakeStatus("synced"),
    blocked: [],
    held: [],
    missing: [],
    exclusions: [],
    ...over,
    host: { ...FAKE_HOST, ...over.host },
  };
}

export const path = (value: string): VaultPath => value as VaultPath;
export const file = (value: string): FileId => value as FileId;

export function fakeBlocked(
  reason: BlockedReason,
  at: string,
  targetPath: string | null = null,
): BlockedItem {
  return {
    path: path(at),
    reason,
    fileId: file(`file-${at}`),
    operationId: `op-${at}` as OperationId,
    contentHash: null,
    targetPath: targetPath === null ? null : path(targetPath),
  };
}

export function fakeHeld(at: string): HeldItem {
  return {
    path: path(at),
    contentHash: `hash-${at}` as ContentHash,
    fileId: file(`file-${at}`),
    epoch: "epoch-1" as EpochId,
  };
}

export function fakeMissing(at: string, hold: string | null = null): MissingItem {
  return { path: path(at), fileId: file(`file-${at}`), holdId: hold as HoldId | null };
}

export function fakeExclusion(kind: LocalExclusion["kind"], at: string): LocalExclusion {
  return { path: path(at), fileId: file(`file-${at}`), kind };
}

export function fakeEvent(code: string, over: Partial<ActivityEvent> = {}): ActivityEvent {
  return {
    id: `event-${code}`,
    atMs: ago(5 * MINUTE),
    code,
    path: "notes/plan.md",
    file: "file-notes/plan.md",
    reason: null,
    otherPath: null,
    count: 1,
    ...over,
  };
}

export const FAKE_PAIRING: PairingFacts = {
  appName: PRODUCT_NAME,
  step: 1,
  again: false,
  address: "https://home.example.net",
  code: "K7M4 9QXT",
  deviceName: "Laptop",
  serverName: "Home server",
  vaultName: "Family",
  alreadyConnectedTo: null,
  problem: null,
  problemCode: null,
  localFiles: 212,
  serverFiles: 8312,
  otherSync: null,
  progress: { done: 2140, total: 8312 },
  secondCopies: 3,
};

export function fakeEntry(over: Partial<HistoryEntryFacts> = {}): HistoryEntryFacts {
  return {
    id: `entry-${over.kind ?? "edit"}`,
    kind: "edit",
    origin: "device",
    deviceName: "Laptop",
    atMs: ago(3 * HOUR),
    sizeBytes: 4200,
    fromPath: null,
    toPath: null,
    revision: "revision-1",
    current: false,
    contentKept: true,
    ...over,
  };
}

export function fakeHistory(over: Partial<HistoryFacts> = {}): HistoryFacts {
  return {
    clock: FAKE_CLOCK,
    path: "notes/plan.md",
    deleted: false,
    sizeBytes: 4200,
    entries: [fakeEntry({ current: true }), fakeEntry({ id: "older", atMs: ago(2 * DAY) })],
    moreToLoad: false,
    restoreOff: null,
    ...over,
  };
}
