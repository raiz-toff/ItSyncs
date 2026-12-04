/**
 * What the server machine receives at `start`: the shared pure policies, plus the ones only the
 * server needs (machine-interface section 3). Every member is a deterministic function of its
 * arguments, so holding it in machine state keeps `step` pure (rule M1). None of them is a store.
 */
import {
  authTagFromBytes,
  type CryptoPort,
  type DeviceId,
  type MachineConfig,
  sha256,
} from "@obsidockd/protocol";
import type { ConnectionId } from "./effects.js";

export interface ServerMachineConfig extends MachineConfig {
  /** Tags and verifies epochs, lineages and positions. The secret stays inside it (rule A1). */
  readonly cryptoPort: CryptoPort;
  /**
   * The live-update connection a device's hints go to (FR-122). Without it no hint is sent, which
   * loses no data, because a device also pulls on a timer (FR-103, FR-123).
   */
  readonly liveUpdateConnection?: (device: DeviceId) => ConnectionId;
  /** The largest slice one download returns. Defaults to `DEFAULT_CHUNK_SIZE`. */
  readonly chunkSize?: number;
  /**
   * When present, a push may carry the content of small files (`PushRequest.contents`), and the
   * capabilities say so: the largest content taken, and the most bytes of content in one push.
   * Absent: none is taken, and the content of a push is left unread.
   */
  readonly inlineContent?: InlineContentLimits;
  /**
   * When present, one request may ask for many small contents, and the capabilities say so: the
   * most contents and the most bytes one answer carries.
   */
  readonly downloadMany?: DownloadManyLimits;
  /** How long after a failed or waiting plain-file step the timer retries it. */
  readonly plainFileRetryMs?: number;
  /**
   * How often the timer runs retention maintenance (FR-012). The schedule belongs to
   * `server-storage-and-retention`, so without it the machine requests no retention timer and runs
   * retention only when the driver delivers a `retention` timer.
   */
  readonly retentionIntervalMs?: number;
  /**
   * How often the timer evaluates device state (FR-106). Without it the machine requests no
   * device-state timer and evaluates only when the driver delivers a `device-state` timer.
   */
  readonly deviceStateIntervalMs?: number;
}

export const DEFAULT_CHUNK_SIZE = 1024 * 1024;
export const DEFAULT_PLAIN_FILE_RETRY_MS = 60_000;

/**
 * Stands in when `start` was given no crypto port: it verifies nothing and its tags verify
 * nowhere. A server holding it may answer from a hold, which needs no secret, and never serves.
 */
export const NO_SECRET: CryptoPort = {
  hash: (bytes) => sha256(bytes),
  tag: () => authTagFromBytes(new Uint8Array(32)),
  verify: () => false,
  generation: () => 0,
};

/** The server policies, and whether they hold a real crypto port. */
export function serverConfigOf(config: MachineConfig): {
  readonly config: ServerMachineConfig;
  readonly hasSecret: boolean;
} {
  const port = (config as Partial<ServerMachineConfig>).cryptoPort;
  if (port === undefined || port === null || typeof port.tag !== "function") {
    return { config: { ...config, cryptoPort: NO_SECRET }, hasSecret: false };
  }
  return { config: config as ServerMachineConfig, hasSecret: true };
}

export interface InlineContentLimits {
  readonly maxContentBytes: number;
  readonly maxRequestBytes: number;
}

export interface DownloadManyLimits {
  readonly maxContents: number;
  readonly maxBytes: number;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** The limits for content inside a push, or null when the server takes none. */
export function inlineContentOf(config: ServerMachineConfig): InlineContentLimits | null {
  const limits = config.inlineContent;
  if (limits === undefined) return null;
  return isCount(limits.maxContentBytes) && isCount(limits.maxRequestBytes) ? limits : null;
}

/** The limits for a download of many contents, or null when the server answers one at a time. */
export function downloadManyOf(config: ServerMachineConfig): DownloadManyLimits | null {
  const limits = config.downloadMany;
  if (limits === undefined) return null;
  return isCount(limits.maxContents) && isCount(limits.maxBytes) ? limits : null;
}

export function chunkSizeOf(config: ServerMachineConfig): number {
  const size = config.chunkSize;
  return size !== undefined && Number.isSafeInteger(size) && size > 0 ? size : DEFAULT_CHUNK_SIZE;
}

export function plainRetryMsOf(config: ServerMachineConfig): number {
  const delay = config.plainFileRetryMs;
  return delay !== undefined && Number.isSafeInteger(delay) && delay > 0
    ? delay
    : DEFAULT_PLAIN_FILE_RETRY_MS;
}

/** The retention interval, or null when none is configured. */
export function retentionIntervalMsOf(config: ServerMachineConfig): number | null {
  const interval = config.retentionIntervalMs;
  return interval !== undefined && Number.isSafeInteger(interval) && interval > 0 ? interval : null;
}
