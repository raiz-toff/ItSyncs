/**
 * Downloads through the transfer effect (FR-049, FR-051, FR-053, FR-101, FR-136).
 *
 * Bytes arrive in ranges. The whole file is hashed with `hash-content` and compared with the
 * expected hash before any staging commit, so a mismatch stages nothing and counts as a failed
 * attempt. Content is tried 3 times, then the file's current revision once.
 *
 * Resuming (FR-101): when a download is interrupted (no answer, a reply-timer expiry under FR-145,
 * or a rejection) the bytes already received are kept in volatile work with `keepPartial`. The
 * next download of the same source continues from that offset through `resumeDownload`, so only
 * the remainder is requested. Only a source whose content cannot change is resumed: a content hash,
 * or a revision with the same expected hash. A file's current revision can change between requests,
 * so it always starts again from offset 0. The assembled bytes are still hashed and compared with
 * the expected hash before any staging commit or vault write, so a resumed download that does not
 * verify is a failed attempt, and the next attempt starts from offset 0 (FR-053). The kept bytes
 * are volatile: a crash loses them and the download starts again.
 */
import type {
  ContentHash,
  DownloadRequest,
  FileId,
  Response,
  RevisionRef,
} from "@obsidockd/protocol";
import { base64Decode } from "../base64.js";
import { changeWork, storeOf } from "../core.js";
import type { PlannedDeviceEffect } from "../effects.js";
import { DOWNLOAD_ATTEMPTS } from "../settings.js";
import type { DeviceState, DownloadProgress } from "../state.js";

export function revisionDownload(
  file: FileId,
  revision: RevisionRef,
  expected: ContentHash,
): DownloadProgress {
  return fresh(file, { revision }, expected, 1);
}

export function currentDownload(file: FileId): DownloadProgress {
  return fresh(file, { file, current: true }, null, 1);
}

/**
 * A revision whose content hash the device does not know, such as the base of a stale operation.
 * The bytes are verified against the hash the server states for them (FR-053).
 */
export function revisionDownloadByStatedHash(
  file: FileId,
  revision: RevisionRef,
): DownloadProgress {
  return fresh(file, { revision }, null, 1);
}

/** The same source again after a failed attempt, or null when every attempt is used (FR-053). */
export function sameSourceAgain(download: DownloadProgress): DownloadProgress | null {
  if (download.attempt >= DOWNLOAD_ATTEMPTS) return null;
  return fresh(download.file, download.source, download.expected, download.attempt + 1);
}

function fresh(
  file: FileId,
  source: DownloadRequest["source"],
  expected: ContentHash | null,
  attempt: number,
): DownloadProgress {
  return {
    file,
    source,
    expected,
    attempt,
    offset: 0,
    parts: [],
    totalSize: null,
    statedHash: null,
    current: null,
  };
}

/** The transfer effect for the next range. */
export function downloadEffect(
  state: DeviceState,
  download: DownloadProgress,
): PlannedDeviceEffect {
  const sync = storeOf(state).state;
  // FR-095: during a reconcile a transfer carries the cold-start ID and the lineage begin issued.
  const reconcile = sync.coldStart?.lineage == null ? null : sync.coldStart;
  const signed = state.phase.kind === "cold-start" ? state.phase.work.signedEpoch : null;
  return {
    kind: "transfer",
    request: {
      kind: "download",
      version: state.settings.protocolVersion,
      vault: state.settings.vault,
      epoch: reconcile === null ? sync.epoch : signed,
      lineage: reconcile === null ? sync.lineage : reconcile.lineage,
      coldStartId: reconcile === null ? null : reconcile.coldStartId,
      source: download.source,
      offset: download.offset,
      length: state.settings.chunkSize,
    },
  };
}

export type DownloadStep =
  /** More ranges are needed. */
  | { readonly kind: "more"; readonly download: DownloadProgress }
  /** Every byte arrived and must now be hashed. */
  | { readonly kind: "complete"; readonly download: DownloadProgress; readonly bytes: Uint8Array }
  /** The server answered but the bytes cannot be right. Counts as a failed attempt. */
  | { readonly kind: "failed" }
  /** No answer, or a rejection: nothing was decided, so the work stops and is tried later. */
  | { readonly kind: "abort" };

function concat(parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Reads one transfer response. */
export function onDownloadResponse(
  download: DownloadProgress,
  response: Response | null,
): DownloadStep {
  if (response === null || typeof response !== "object") return { kind: "abort" };
  if (response.kind === "rejection") return { kind: "abort" };
  // The server does not hold what was named: a failed attempt, never content (FR-049, FR-053).
  if (response.kind === "download-not-held") return { kind: "failed" };
  if (response.kind !== "download") return { kind: "failed" };
  // An answer for the current revision must name that revision. Without it nothing says which
  // content was sent, so it can never become the file's base (FR-049, FR-136).
  if (isCurrent(download) && response.current === undefined) return { kind: "failed" };
  if (download.expected !== null && response.hash !== download.expected) return { kind: "failed" };
  if (download.statedHash !== null && response.hash !== download.statedHash) {
    return { kind: "failed" };
  }
  if (response.offset !== download.offset) return { kind: "failed" };
  const bytes = base64Decode(response.bytes);
  if (bytes === null) return { kind: "failed" };
  const total = response.totalSize;
  if (!Number.isSafeInteger(total) || total < 0) return { kind: "failed" };
  if (download.totalSize !== null && total !== download.totalSize) return { kind: "failed" };
  const offset = download.offset + bytes.length;
  if (offset > total) return { kind: "failed" };
  const current =
    response.current === undefined
      ? download.current
      : {
          revision: response.current.revision,
          path: response.current.path,
          state: response.current.state,
        };
  const next: DownloadProgress = {
    ...download,
    offset,
    parts: [...download.parts, bytes],
    totalSize: total,
    statedHash: response.hash,
    current,
  };
  // A deleted current revision carries no content to read.
  if (current !== null && current.state === "deleted") {
    return { kind: "complete", download: next, bytes: new Uint8Array(0) };
  }
  if (offset < total) {
    if (bytes.length === 0) return { kind: "failed" };
    return { kind: "more", download: next };
  }
  return { kind: "complete", download: next, bytes: concat(next.parts) };
}

function isCurrent(download: DownloadProgress): boolean {
  return "current" in download.source;
}

/**
 * The hash the downloaded bytes must have. A current-revision download has no expected hash of its
 * own, so it takes the hash the server stated only alongside the revision that names it. With no
 * such revision there is nothing to verify against, and null fails every comparison (FR-053).
 */
export function expectedHash(download: DownloadProgress): ContentHash | null {
  if (download.expected !== null) return download.expected;
  if (isCurrent(download) && download.current === null) return null;
  return download.statedHash;
}

/**
 * The next attempt after a failure, or null when every attempt is used: 3 at the named content,
 * then 1 at the file's current revision (FR-049).
 */
export function nextAttempt(download: DownloadProgress): DownloadProgress | null {
  const current = "current" in download.source;
  if (!current && download.attempt < DOWNLOAD_ATTEMPTS) {
    return fresh(download.file, download.source, download.expected, download.attempt + 1);
  }
  if (!current) return currentDownload(download.file);
  return null;
}

// Resuming (FR-101).

/** A source whose bytes never change: a content hash, or a revision with a known expected hash. */
function immutable(download: DownloadProgress): boolean {
  if ("hash" in download.source) return true;
  return "revision" in download.source && download.expected !== null;
}

function sameSource(a: DownloadProgress, b: DownloadProgress): boolean {
  if (a.expected !== b.expected) return false;
  if ("hash" in a.source && "hash" in b.source) return a.source.hash === b.source.hash;
  if ("revision" in a.source && "revision" in b.source) {
    return (
      a.source.revision.revision === b.source.revision.revision &&
      a.source.revision.epoch === b.source.revision.epoch
    );
  }
  return false;
}

/**
 * The download was interrupted before it completed. Bytes already received from a source that
 * cannot change are kept, replacing anything kept before, so the next download of it resumes.
 */
export function keepPartial(state: DeviceState, download: DownloadProgress): DeviceState {
  if (!immutable(download) || download.offset === 0 || download.totalSize === null) return state;
  if (download.offset >= download.totalSize) return state;
  return changeWork(state, { partialDownload: download });
}

/**
 * A download about to start. When the bytes kept from an interrupted download of the same source
 * match it, it continues from their offset, and the kept bytes are taken out of volatile work so
 * they are used once. A later attempt after a failed one always starts from offset 0.
 */
export function resumeDownload(
  state: DeviceState,
  download: DownloadProgress,
): { readonly state: DeviceState; readonly download: DownloadProgress } {
  const kept = state.work.partialDownload;
  if (kept === undefined || download.offset !== 0 || download.attempt !== 1) {
    return { state, download };
  }
  if (!immutable(download) || !sameSource(kept, download)) return { state, download };
  const { partialDownload: _taken, ...work } = state.work;
  return {
    state: { ...state, work },
    download: {
      ...download,
      offset: kept.offset,
      parts: kept.parts,
      totalSize: kept.totalSize,
      statedHash: kept.statedHash,
    },
  };
}
