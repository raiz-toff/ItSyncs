/**
 * Content upload (FR-025, FR-096, FR-097, FR-136).
 *
 * `content-missing` names content the server needs. The device asks which chunks the server holds,
 * reads each missing chunk from the frozen bytes with `read-staged`, never from the vault, computes
 * the chunk's hash with `hash-content` over exactly those bytes, and sends it. When every hash is
 * uploaded the deferred operations are retried with the same operation IDs.
 *
 * A chunk the server refuses is read, hashed and sent again (FR-097). A session the server reports
 * expired is replaced by asking for the status again, which opens a new one; the edit stays queued
 * throughout (FR-099). No answer within the reply timer (FR-145) fails the transfer like a lost
 * connection: the upload waits for the retry timer and then asks again which chunks the server
 * holds, so only the rest are sent (FR-096).
 */
import {
  type ContentHash,
  type Response,
  type TransferEnvelope,
  toByteSize,
  toSafeCount,
} from "@obsidockd/protocol";
import { base64Encode } from "../base64.js";
import { rulesAheadDue } from "../cold-start/common.js";
import { changeWork, endJob, runEffects, startJob, storeOf } from "../core.js";
import type { PlannedDeviceEffect } from "../effects.js";
import { reactToTransferRejection } from "../rejections.js";
import { rowsBy } from "../row-index.js";
import { RETRY_DELAY_MS, UPLOAD_ATTEMPTS } from "../settings.js";
import type { DeviceState, UploadJob } from "../state.js";
import { QUEUE } from "../tables.js";

/** New sessions asked for after expiries, per upload job, before an expiry counts as a failure. */
const SESSION_RESTARTS = 2;

function envelopeOf(state: DeviceState): TransferEnvelope {
  const sync = storeOf(state).state;
  // FR-095: during a reconcile a transfer carries the cold-start ID and the lineage begin issued.
  const reconcile = sync.coldStart?.lineage == null ? null : sync.coldStart;
  const signed = state.phase.kind === "cold-start" ? state.phase.work.signedEpoch : null;
  return {
    version: state.settings.protocolVersion,
    vault: state.settings.vault,
    epoch: reconcile === null ? sync.epoch : signed,
    lineage: reconcile === null ? sync.lineage : reconcile.lineage,
    coldStartId: reconcile === null ? null : reconcile.coldStartId,
  };
}

/** The size frozen with the queue item that names this content (FR-019). */
function sizeOf(state: DeviceState, hash: ContentHash): number | null {
  for (const item of rowsBy(storeOf(state).queue, QUEUE, "content", hash)) {
    if (item.contentHash === hash && typeof item.contentSize === "number") return item.contentSize;
    if (item.deviceVersionHash === hash && typeof item.deviceVersionSize === "number") {
      return item.deviceVersionSize;
    }
  }
  return null;
}

function statusEffect(state: DeviceState, hash: ContentHash, size: number): PlannedDeviceEffect {
  return {
    kind: "transfer",
    request: {
      ...envelopeOf(state),
      kind: "upload-status",
      hash,
      size,
      chunkSize: state.settings.chunkSize,
    },
  };
}

/** Starts uploading the first waiting content, or returns the state unchanged when none waits. */
export function startUpload(state: DeviceState): DeviceState {
  const hash = state.work.uploads[0];
  if (hash === undefined) return state;
  const size = sizeOf(state, hash);
  const job: UploadJob = {
    kind: "upload",
    stage: size === null ? "read" : "status",
    hash,
    size,
    missing: [],
    chunk: null,
    failures: 0,
  };
  // Content whose size is unknown is read whole once, to learn its length.
  if (size === null) return startJob(state, job, [{ kind: "read-staged", hash, range: null }]);
  return startJob(state, job, [statusEffect(state, hash, size)]);
}

function chunkCount(size: number, chunkSize: number): number {
  return size === 0 ? 1 : Math.ceil(size / chunkSize);
}

/** The upload of this content is finished: the operations that need it may be retried. */
function uploaded(state: DeviceState, job: UploadJob): DeviceState {
  // No hash stands in the list twice, and the first is the one being uploaded.
  const { uploads: waiting } = state.work;
  const uploads =
    waiting[0] === job.hash ? waiting.slice(1) : waiting.filter((hash) => hash !== job.hash);
  return changeWork(endJob(state), {
    uploads,
    deferredRetryDue: uploads.length === 0 ? true : state.work.deferredRetryDue,
  });
}

/**
 * No answer, or a rejection. A rejection that stops syncing or starts a reconcile takes Table R's
 * reaction. Otherwise the server cannot take the content now, so everything waits for the retry
 * timer.
 */
function refused(state: DeviceState, response: Response | null): DeviceState {
  const reacted = response?.kind === "rejection" ? reactToTransferRejection(state, response) : null;
  return reacted ?? stopped(state);
}

/** The server cannot take the content now. Everything waits for the retry timer. */
function stopped(state: DeviceState): DeviceState {
  return runEffects(changeWork(endJob(state), { uploadWaiting: true }), [
    { kind: "schedule-timer", purpose: "retry", delayMs: toSafeCount(RETRY_DELAY_MS) },
  ]);
}

function failed(state: DeviceState, job: UploadJob): DeviceState {
  const failures = job.failures + 1;
  if (failures >= UPLOAD_ATTEMPTS || job.size === null) return stopped(state);
  return startJob(state, { ...job, stage: "status", failures, missing: [], chunk: null }, [
    statusEffect(state, job.hash, job.size),
  ]);
}

function nextChunk(state: DeviceState, job: UploadJob): DeviceState {
  const index = job.missing[0];
  if (index === undefined || job.size === null) {
    // Every chunk was sent. The status says whether the server assembled and verified it.
    if (job.size === null) return stopped(state);
    return startJob(state, { ...job, stage: "status", chunk: null }, [
      statusEffect(state, job.hash, job.size),
    ]);
  }
  const chunkSize = state.settings.chunkSize;
  const offset = index * chunkSize;
  const length = Math.max(0, Math.min(chunkSize, job.size - offset));
  return startJob(state, { ...job, stage: "read", chunk: null }, [
    {
      kind: "read-staged",
      hash: job.hash,
      range: { offset: toByteSize(offset), length: toByteSize(length) },
    },
  ]);
}

/** The chunks the server does not report as received, in order (FR-096). */
function missingChunks(state: DeviceState, size: number, received: readonly number[]): number[] {
  const held = new Set(received);
  const missing: number[] = [];
  for (let i = 0; i < chunkCount(size, state.settings.chunkSize); i++) {
    if (!held.has(i)) missing.push(i);
  }
  return missing;
}

/**
 * FR-099: the server reported the session expired. The device asks for the status again, which
 * opens a new session, and the edit stays queued. An expiry reported on a chunk is reported once
 * more by the next status, so two restarts cover one expiry. Beyond that it counts as a failure,
 * so an upload that keeps expiring still waits for the retry timer.
 */
function restarted(state: DeviceState, job: UploadJob): DeviceState {
  const restarts = (job.restarts ?? 0) + 1;
  if (restarts > SESSION_RESTARTS || job.size === null) return failed(state, job);
  return startJob(state, { ...job, stage: "status", restarts, missing: [], chunk: null }, [
    statusEffect(state, job.hash, job.size),
  ]);
}

function onStatus(state: DeviceState, job: UploadJob, response: Response | null): DeviceState {
  if (response === null || response.kind === "rejection") return refused(state, response);
  if (response.kind !== "upload-status" && response.kind !== "upload-chunk")
    return failed(state, job);
  if (response.state === "complete") return uploaded(state, job);
  if (response.state === "expired") return restarted(state, job);
  if (response.state !== "open" || job.size === null) return failed(state, job);
  return nextChunk(state, {
    ...job,
    missing: missingChunks(state, job.size, response.receivedChunks),
  });
}

/**
 * FR-097: the server refused the chunk because its bytes did not verify. The same chunk is read
 * from the staged bytes, hashed and sent again first, then whatever else the server lacks. Each
 * refusal counts as a failed attempt.
 */
function resend(
  state: DeviceState,
  job: UploadJob,
  index: number,
  received: readonly number[],
): DeviceState {
  const failures = job.failures + 1;
  if (failures >= UPLOAD_ATTEMPTS || job.size === null) return stopped(state);
  const rest = missingChunks(state, job.size, received).filter((i) => i !== index);
  return nextChunk(state, { ...job, failures, missing: [index, ...rest], chunk: null });
}

function onRead(state: DeviceState, job: UploadJob, bytes: Uint8Array | null): DeviceState {
  // The frozen bytes are gone, so this content cannot be uploaded now.
  if (bytes === null) return stopped(state);
  if (job.size === null) {
    const sized: UploadJob = { ...job, size: bytes.length };
    return startJob(state, { ...sized, stage: "status" }, [
      statusEffect(state, job.hash, bytes.length),
    ]);
  }
  return startJob(state, { ...job, stage: "hash", chunk: bytes }, [
    { kind: "hash-content", bytes },
  ]);
}

function onChunkHash(state: DeviceState, job: UploadJob, chunkHash: ContentHash): DeviceState {
  const index = job.missing[0];
  if (index === undefined || job.chunk === null) return failed(state, job);
  return startJob(state, { ...job, stage: "chunk" }, [
    {
      kind: "transfer",
      request: {
        ...envelopeOf(state),
        kind: "upload-chunk",
        hash: job.hash,
        index,
        chunkHash,
        bytes: base64Encode(job.chunk),
      },
    },
  ]);
}

function onChunk(state: DeviceState, job: UploadJob, response: Response | null): DeviceState {
  if (response === null || response.kind === "rejection") return refused(state, response);
  if (response.kind !== "upload-chunk") return failed(state, job);
  if (response.state === "complete") return uploaded(state, job);
  if (response.state === "expired") return restarted(state, job);
  const index = job.missing[0];
  if (response.state === "open" && !response.accepted && index !== undefined) {
    return resend(state, job, index, response.receivedChunks);
  }
  if (response.state !== "open" || !response.accepted) return failed(state, job);
  return nextChunk(state, { ...job, missing: job.missing.slice(1), chunk: null });
}

export function onUploadResult(state: DeviceState, job: UploadJob, value: unknown): DeviceState {
  // FR-066: the rules changed during a reconcile. They are read before any more content is sent, and
  // the upload begins again from the server's status when they still allow it.
  if (rulesAheadDue(state)) return endJob(state);
  switch (job.stage) {
    case "status":
      return onStatus(state, job, value as Response | null);
    case "read":
      return onRead(state, job, value as Uint8Array | null);
    case "hash":
      return onChunkHash(state, job, value as ContentHash);
    case "chunk":
      return onChunk(state, job, value as Response | null);
    default:
      return endJob(state);
  }
}
