/** What the host needs from its platform, beside the vault and the network. */

import type {
  ContentHasher,
  DeviceCapabilitiesSource,
  DeviceIdentityPort,
  DeviceStore,
  HeldItemChoices,
  MaybePromise,
  MergePolicy,
  StatusSink,
  VaultPath,
} from "@obsidockd/protocol";
import type { UnsafePath } from "./vault/path-guard.js";

/** One-shot timers of the main window, and a monotonic clock such as `performance.now`. */
export interface HostClock {
  nowMs(): number;
  /** Wall-clock time, comparable with file modification times. Never reaches the core (FR-008). */
  wallMs(): number;
  setTimer(run: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}

/** `crypto.getRandomValues`. */
export interface HostRandom {
  fill(bytes: Uint8Array): void;
}

/** A word of a closed vocabulary. The type admits no text built at run time. */
export type LogValue = number | boolean;

/**
 * A log line is a fixed code with counts, durations and flags. There is no field for text, so no
 * file content, path, token or server answer can reach a log.
 */
export type LogCode =
  | "host-started"
  | "host-stopped"
  | "machine-started"
  | "machine-restarting"
  | "machine-step-threw"
  | "effect-threw"
  | "input-dropped"
  | "sink-threw"
  | "rule-broken"
  | "answer-dropped"
  | "answer-unreadable"
  | "answer-status"
  | "too-many-open-requests"
  | "hint-socket-open"
  | "hint-socket-closed"
  | "hint-unreadable"
  | "intent-io-failed"
  | "intent-view-busy"
  | "name-clash"
  | "folder-clash"
  | "file-withheld"
  | "file-recovered"
  | "file-put-back"
  | "path-refused"
  | "sweep"
  | "delete-dropped"
  | "echo-dropped"
  | "event-path-unusable"
  | "hash-cache-loaded"
  | "suspension-noticed"
  | "disk-full"
  | "disk-full-trying"
  | "disk-full-over"
  | "sync-stalled"
  | "sync-stalled-over";

export interface HostLog {
  write(code: LogCode, fields?: Readonly<Record<string, LogValue>>): void;
}

/** Holds the one right to run on this vault. */
export interface RunGuard {
  /** `busy` when another copy holds it, `unsupported` when the platform has no lock. */
  acquire(): Promise<{ readonly release: () => void } | "busy" | "unsupported">;
}

/** Why a file of this device is left alone. Shown to the user by the plugin, never logged. */
export type WithheldReason = "too-large" | "unreadable" | "name-clash" | "folder-clash";

export interface VaultNotices {
  /** A file the host cannot sync from this device stays untouched, and the user must know. */
  withheld(path: VaultPath, reason: WithheldReason): void;
  /** A file the host had moved aside is kept at a visible path. */
  recovered(path: VaultPath): void;
  /**
   * A change that came from the server named a path this device never writes to, such as a hidden
   * folder or a place outside the vault, and nothing was changed (security review, finding S1).
   * The path is the server's own text and may be anything. Without this, `withheld` is told the
   * path with the reason `unreadable`, the closest there is.
   */
  refused?(path: string, why: UnsafePath): void;
}

export type StopReason =
  /** Another copy of the plugin syncs this vault. */
  | "another-copy"
  /** No lock can be taken on this platform (X7-D). */
  | "no-lock"
  /** More than three restarts within five minutes. */
  | "restarting-too-often"
  /** The plugin was unloaded. */
  | "unloaded";

/** The device's ports other than the vault and the network. */
export interface DevicePorts {
  /** Opens the store. Called at every start of the machine, never while another store is open. */
  openStore(): MaybePromise<DeviceStore>;
  /** Closes a store, after its last call has settled. */
  closeStore?(store: DeviceStore): MaybePromise<void>;
  readonly hasher: ContentHasher;
  readonly capabilities: DeviceCapabilitiesSource;
  readonly merge: MergePolicy;
  readonly choices: HeldItemChoices;
  readonly status: StatusSink;
  readonly identity: DeviceIdentityPort;
  /** Free bytes as `navigator.storage.estimate` sees them, or null. Asked only while full. */
  freeSpace?(): MaybePromise<number | null>;
}
