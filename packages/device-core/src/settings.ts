/**
 * What `start` receives (machine-interface section 3), resolved once into plain settings.
 *
 * The pure policies are kept in machine state because `step` receives no configuration. They are
 * deterministic functions, so keeping them there does not make a step depend on anything but its
 * state, its input and `env` (rule M1).
 */
import type {
  DeviceCapabilities,
  MachineConfig,
  PathPolicy,
  SelectiveSyncRules,
  VaultId,
  VaultPath,
} from "@obsidockd/protocol";
import type { IdentityObserver } from "./identity/observer.js";
import { deviceVersions, initialVersion } from "./versions.js";

/** The device's configuration. Every field beyond `MachineConfig` has a default. */
export interface DeviceConfig extends MachineConfig {
  /** Platform limits and the evaluation of selective-sync rules. */
  readonly capabilities?: DeviceCapabilities;
  /** The vault this device's token is scoped to. */
  readonly vault?: VaultId;
  /** Bytes per upload chunk and per download request. */
  readonly chunkSize?: number;
  readonly softwareVersion?: string;
  /**
   * The protocol versions this device's software supports. Defaults to the current version alone.
   * The device sends at the highest until the server's capabilities or a `version-unsupported`
   * rejection say otherwise (FR-088, FR-094).
   */
  readonly protocolVersions?: readonly number[];
  /** Told what the seen map and the stamps say beside each decision (data-model 3.11). */
  readonly identity?: IdentityObserver;
  /**
   * True: the device asks the server for its capabilities at each start, and where the server says
   * it can, small contents travel inside the push that names them, and many small contents are
   * asked for in one download. False or absent: every content goes one by one, as with a server
   * that says nothing of it, and the device's traffic is what it was before these existed.
   */
  readonly batching?: boolean;
}

export interface DeviceSettings {
  readonly paths: PathPolicy;
  readonly capabilities: DeviceCapabilities;
  readonly vault: VaultId;
  readonly chunkSize: number;
  readonly softwareVersion: string;
  /** The version the device sends at now (FR-086). */
  readonly protocolVersion: number;
  /** The versions the device supports, lowest first. */
  readonly supportedVersions: readonly number[];
  readonly identity?: IdentityObserver;
  /** `DeviceConfig.batching`. */
  readonly batching: boolean;
}

/** The single-vault default the simulation kernel uses. A real driver always names the vault. */
export const DEFAULT_VAULT: VaultId = "vault-1";
export const DEFAULT_CHUNK_SIZE = 65_536;
export const DEFAULT_SOFTWARE_VERSION = "0.0.0";

/** FR-057: a pull at least every 5 minutes of active time. 270,000 ms leaves a margin. */
export const PULL_INTERVAL_MS = 270_000;
/** The wait before a deferred item, a failed local write or a failed transfer is tried again. */
export const RETRY_DELAY_MS = 30_000;
/**
 * FR-145: the reply timer. A sequenced request, or a transfer, with no reply after this much
 * machine time is treated as a lost connection. The duration is fixed, not adaptive. During a
 * content transfer it counts from the last chunk sent or received, because each chunk arms it again.
 */
export const REPLY_TIMEOUT_MS = 30_000;
/**
 * FR-145: the longest wait before a retry. Each consecutive reply-timer expiry with no valid reply
 * between them doubles the retry wait, starting from `RETRY_DELAY_MS`, up to this cap.
 */
export const RETRY_BACKOFF_CAP_MS = 300_000;

/** The wait before a retry after `expiries` consecutive reply-timer expiries (FR-145). */
export function retryDelayMs(expiries: number): number {
  let delay = RETRY_DELAY_MS;
  for (let i = 1; i < expiries && delay < RETRY_BACKOFF_CAP_MS; i++) delay *= 2;
  return Math.min(delay, RETRY_BACKOFF_CAP_MS);
}
/**
 * FR-021, FR-145: a push carries at most this many operations, because the server answers a push
 * once, after the last one, and a larger push would outlast the 30,000 ms reply timer.
 */
export const MAX_PUSH_OPERATIONS = 200;
/** FR-049: content that fails verification is tried 3 times before the current revision. */
export const DOWNLOAD_ATTEMPTS = 3;
/** Upload attempts per content before the upload waits for the retry timer. */
export const UPLOAD_ATTEMPTS = 3;

/** Capabilities used when the configuration names none: every path the path policy accepts fits. */
function defaultCapabilities(paths: PathPolicy): DeviceCapabilities {
  return {
    canRepresent: (path: VaultPath) => paths.check(path).ok,
    fitsOnDevice: () => true,
    inSelectiveSync: (rules: SelectiveSyncRules, path: VaultPath) =>
      !rules.excludedFolders.some(
        (folder) => paths.sameKey(folder, path) || paths.isAncestor(folder, path),
      ),
  };
}

export function resolveSettings(config: MachineConfig): DeviceSettings {
  const device = config as DeviceConfig;
  const chunk = device.chunkSize;
  const supportedVersions = deviceVersions(device.protocolVersions);
  return {
    paths: config.paths,
    capabilities: device.capabilities ?? defaultCapabilities(config.paths),
    vault: device.vault ?? DEFAULT_VAULT,
    chunkSize:
      typeof chunk === "number" && Number.isSafeInteger(chunk) && chunk > 0
        ? chunk
        : DEFAULT_CHUNK_SIZE,
    softwareVersion: device.softwareVersion ?? DEFAULT_SOFTWARE_VERSION,
    protocolVersion: initialVersion(supportedVersions),
    supportedVersions,
    batching: device.batching === true,
    ...(device.identity === undefined ? {} : { identity: device.identity }),
  };
}
