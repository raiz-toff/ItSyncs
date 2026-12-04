/**
 * Stale resolution (FR-035, FR-029, FR-030, machine-interface section 5.3 action 7).
 *
 * An edit or merge the server answered `stale` waits as `resolving`. The device reads the frozen
 * bytes of its own version with `read-staged`, fetches the server's current content, then the
 * content of the revision that version was derived from, calls the merge effect and validates the
 * output. Merged content is hashed with `hash-content`, staged, and then a merge operation holding
 * both the device version and the merged content takes the resolved operation's place, with the
 * current revision as its base. Each operation that takes the place keeps the queue position of the
 * one it resolves (FR-026) and carries `staleRounds` on, so consecutive rounds are counted across
 * the edit and the merges that follow it.
 *
 * The device pushes a conflict copy of its version instead when the merge returns "conflict",
 * validation fails, the base content is unavailable, the server returns `merge-rejected`, or the
 * operation has received `stale` in 3 consecutive rounds. When the current revision is a delete,
 * the device pushes its version as an edit, which Table E decides (`revived`).
 *
 * Every round merges the same three-way input: the device's own version (the user's frozen content,
 * never a previous round's merged content), the revision that version was derived from as the
 * base, and the server's current content. A merge's own base is the current revision it merged
 * against, so the version's base travels on as `versionBase`. Merged content a `stale` result left
 * uncommitted is machine output, not a version the user saved: the next round recomputes it from
 * the same device version, and the device version is what every round carries and what a `merged`
 * outcome stores as history (FR-029, FR-035).
 */
import {
  type ContentHash,
  type DeviceEnv,
  type MergeResult,
  type OperationId,
  type QueueItem,
  type RevisionRef,
  toByteSize,
  toSafeCount,
  type ValidationResult,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  bindingOf,
  changeWork,
  commitEffect,
  endJob,
  newOperationId,
  runEffects,
  startJob,
  storeOf,
} from "../core.js";
import { Draft } from "../mirror.js";
import {
  currentDownload,
  downloadEffect,
  expectedHash,
  onDownloadResponse,
  revisionDownloadByStatedHash,
  sameSourceAgain,
} from "../pull/download.js";
import { rowsThat } from "../row-index.js";
import { RETRY_DELAY_MS } from "../settings.js";
import type { DeviceState, DownloadProgress, ResolveJob } from "../state.js";
import { QUEUE } from "../tables.js";

/** At this many consecutive `stale` results the device pushes a conflict copy (FR-035). */
export const STALE_ROUND_LIMIT = 3;

/** The kinds a `stale` result can name, and so the kinds a resolution resolves. */
const RESOLVED_KINDS: readonly QueueItem["kind"][] = ["edit", "merge"];

/** The device's own version: an edit's content, or the device version a merge carries. */
export function deviceVersionOf(item: QueueItem): {
  readonly hash: ContentHash | null;
  readonly size: QueueItem["contentSize"];
} {
  return item.kind === "merge"
    ? { hash: item.deviceVersionHash, size: item.deviceVersionSize ?? null }
    : { hash: item.contentHash, size: item.contentSize ?? null };
}

/** The revision the device's own version was derived from: the base its merges start from. */
export function versionBaseOf(item: QueueItem): RevisionRef | null {
  return item.versionBase ?? item.base;
}

/** The stale operation to resolve next, in queue order, or null. */
export function staleCandidate(state: DeviceState): QueueItem | null {
  if (state.store === null) return null;
  for (const item of rowsThat(state.store.queue, QUEUE, "resolving")) {
    if (!RESOLVED_KINDS.includes(item.kind)) continue;
    if (state.work.resolveRetry.includes(item.operationId)) continue;
    return item;
  }
  return null;
}

// The operation that takes a resolved operation's place.

/**
 * The fields every replacement shares. It is complete before it is first sent, so it is `frozen`:
 * its base was decided by the resolution, not by FR-026, and no later outcome changes it.
 */
function replacement(
  item: QueueItem,
  env: DeviceEnv,
  fields: Pick<QueueItem, "kind" | "base" | "contentHash" | "contentSize"> &
    Partial<Pick<QueueItem, "deviceVersionHash" | "deviceVersionSize" | "versionBase">>,
): QueueItem {
  return {
    operationId: newOperationId(env),
    position: item.position,
    status: "frozen",
    target: item.target,
    deviceVersionHash: null,
    deviceVersionSize: null,
    versionBase: null,
    ...fields,
    derivedFromHash: item.derivedFromHash,
    derivedFromPath: item.derivedFromPath,
    staleRounds: item.staleRounds,
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
    // FR-068 (seed 1083): the only record of the path, once the file's binding has ended.
    ...(item.lastPath === undefined ? {} : { lastPath: item.lastPath }),
  };
}

/** Removes the resolved operation and puts its replacement in the same commit. */
function replace(draft: Draft, item: QueueItem, next: QueueItem): void {
  draft.removeItem(item.operationId);
  draft.putItem(next);
  draft.dropStagedIfUnused(item.contentHash);
  draft.dropStagedIfUnused(item.deviceVersionHash);
}

/** A conflict-copy operation holding the device's version (FR-030, FR-035). */
export function conflictCopyFor(item: QueueItem, env: DeviceEnv, base: RevisionRef | null) {
  const version = deviceVersionOf(item);
  return replacement(item, env, {
    kind: "conflict-copy",
    base: base ?? item.base,
    contentHash: version.hash,
    contentSize: version.size,
  });
}

/** Replaces `item` with a conflict copy of the device's version. */
export function replaceWithConflictCopy(
  draft: Draft,
  item: QueueItem,
  env: DeviceEnv,
  base: RevisionRef | null,
): QueueItem {
  const next = conflictCopyFor(item, env, base);
  replace(draft, item, next);
  return next;
}

// The resolution job.

function job(item: QueueItem, fields: Partial<ResolveJob>): ResolveJob {
  return {
    kind: "resolve",
    stage: "read",
    operationId: item.operationId,
    device: null,
    current: null,
    base: null,
    download: null,
    bytes: null,
    merged: null,
    mergedHash: null,
    ...fields,
  };
}

/** The file a resolving operation names. */
function fileOf(item: QueueItem) {
  return item.target.kind === "file" ? item.target.file : null;
}

/** Starts resolving the first stale operation (machine-interface 5.3, action 7). */
export function startResolve(state: DeviceState): DeviceState {
  const item = staleCandidate(state);
  if (item === null) return state;
  const file = fileOf(item);
  const version = deviceVersionOf(item).hash;
  if (file === null || version === null) return giveUp(state, item.operationId);
  // Every round merges from the device's own version (see the header).
  return startJob(state, job(item, { stage: "read" }), [
    { kind: "read-staged", hash: version, range: null },
  ]);
}

/**
 * Nothing was decided, as when the server could not be reached: the operation stays `resolving`
 * and is tried again when the retry timer fires.
 */
function giveUp(state: DeviceState, operationId: OperationId): DeviceState {
  const stopped = changeWork(endJob(state), {
    resolveRetry: [...state.work.resolveRetry, operationId],
  });
  return runEffects(stopped, [
    { kind: "schedule-timer", purpose: "retry", delayMs: toSafeCount(RETRY_DELAY_MS) },
  ]);
}

/** The resolving operation, if it is still the one this job started for. */
function itemOf(state: DeviceState, current: ResolveJob): QueueItem | null {
  const item = storeOf(state).queue.find((q) => q.operationId === current.operationId);
  return item !== undefined && item.status === "resolving" ? item : null;
}

function download(state: DeviceState, current: ResolveJob, next: DownloadProgress): DeviceState {
  const stage =
    current.stage === "current" || current.stage === "verify-current" ? "current" : "base";
  return startJob(state, { ...current, stage, download: next, bytes: null }, [
    downloadEffect(state, next),
  ]);
}

/** Commits a conflict copy of the device's version in place of the operation. */
function pushConflictCopy(
  state: DeviceState,
  item: QueueItem,
  env: DeviceEnv,
  base: RevisionRef | null,
): DeviceState {
  const draft = new Draft(storeOf(state));
  replaceWithConflictCopy(draft, item, env, base);
  return runEffects(endJob(state), commitEffect(draft.transaction()));
}

/**
 * `stale` named a delete: the device pushes its version as an edit, which Table E decides. The
 * edit's base is the revision the version was derived from, never the delete revision, whose
 * content the version was not made from (INV-11, SP-284, SP-289). Table E row 2 revives F
 * whatever revision of its lineage the base names.
 */
function pushVersionAsEdit(state: DeviceState, item: QueueItem, env: DeviceEnv): DeviceState {
  const base = versionBaseOf(item);
  if (base === null) return giveUp(state, item.operationId);
  const draft = new Draft(storeOf(state));
  const version = deviceVersionOf(item);
  replace(
    draft,
    item,
    replacement(item, env, {
      kind: "edit",
      base,
      contentHash: version.hash,
      contentSize: version.size,
    }),
  );
  return runEffects(endJob(state), commitEffect(draft.transaction()));
}

/** A merge operation holding both the device's version and the merged content (FR-035). */
function pushMerge(
  state: DeviceState,
  item: QueueItem,
  env: DeviceEnv,
  base: RevisionRef,
  merged: { readonly hash: ContentHash; readonly size: number },
): DeviceState {
  const draft = new Draft(storeOf(state));
  const version = deviceVersionOf(item);
  replace(
    draft,
    item,
    replacement(item, env, {
      kind: "merge",
      base,
      contentHash: merged.hash,
      contentSize: toByteSize(merged.size),
      deviceVersionHash: version.hash,
      deviceVersionSize: version.size,
      versionBase: versionBaseOf(item),
    }),
  );
  return runEffects(endJob(state), commitEffect(draft.transaction()));
}

/** The path the merge policy is asked about: the file's local path. */
function mergePath(state: DeviceState, item: QueueItem, fallback: VaultPath): VaultPath {
  const file = fileOf(item);
  const binding = file === null ? null : bindingOf(storeOf(state), file);
  return binding?.path ?? fallback;
}

function isMerged(value: unknown): value is Extract<MergeResult, { kind: "merged" }> {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "merged" &&
    (value as { content?: unknown }).content instanceof Uint8Array
  );
}

function isAccepted(value: unknown): value is Extract<ValidationResult, { kind: "accepted" }> {
  return (
    typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "accepted"
  );
}

/** A transfer answered while the current or the base content is downloaded. */
function onTransfer(
  state: DeviceState,
  current: ResolveJob,
  item: QueueItem,
  value: unknown,
  env: DeviceEnv,
): DeviceState {
  const progress = current.download as DownloadProgress;
  const step = onDownloadResponse(progress, value as never);
  switch (step.kind) {
    case "abort":
      return giveUp(state, item.operationId);
    case "failed":
      return failedAttempt(state, current, item, env);
    case "more":
      return download(state, current, step.download);
    case "complete": {
      const stated = step.download.current;
      if (current.stage === "current" && stated !== null && stated.state === "deleted") {
        // FR-035: `stale` named a delete revision.
        return pushVersionAsEdit(state, item, env);
      }
      const verify = current.stage === "current" ? "verify-current" : "verify-base";
      return startJob(
        state,
        { ...current, stage: verify, download: step.download, bytes: step.bytes },
        [{ kind: "hash-content", bytes: step.bytes }],
      );
    }
    default:
      return step satisfies never;
  }
}

/**
 * A download whose bytes cannot be right counts as a failed attempt (FR-053). The base content is
 * unavailable once every attempt has failed, which makes a conflict copy (FR-035). The current
 * content is needed for any decision, so its resolution waits for the retry timer instead.
 */
function failedAttempt(
  state: DeviceState,
  current: ResolveJob,
  item: QueueItem,
  env: DeviceEnv,
): DeviceState {
  const again = sameSourceAgain(current.download as DownloadProgress);
  if (again !== null) return download(state, current, again);
  if (current.stage === "base" || current.stage === "verify-base") {
    return pushConflictCopy(state, item, env, current.current?.revision ?? null);
  }
  return giveUp(state, item.operationId);
}

/** The current content is verified: decide the round, then fetch the base content. */
function onCurrentVerified(
  state: DeviceState,
  current: ResolveJob,
  item: QueueItem,
  hash: ContentHash,
  env: DeviceEnv,
): DeviceState {
  const progress = current.download as DownloadProgress;
  const stated = progress.current;
  if (current.bytes === null || stated === null || hash !== expectedHash(progress)) {
    return failedAttempt(state, current, item, env);
  }
  // FR-035: after 3 consecutive `stale` rounds the device pushes a conflict copy.
  if (item.staleRounds >= STALE_ROUND_LIMIT) {
    return pushConflictCopy(state, item, env, stated.revision);
  }
  const file = fileOf(item);
  const base = versionBaseOf(item);
  if (file === null || base === null) {
    return pushConflictCopy(state, item, env, stated.revision);
  }
  const read: ResolveJob = {
    ...current,
    stage: "base",
    current: { revision: stated.revision, path: stated.path, bytes: current.bytes },
  };
  return download(state, read, revisionDownloadByStatedHash(file, base));
}

function onBaseVerified(
  state: DeviceState,
  current: ResolveJob,
  item: QueueItem,
  hash: ContentHash,
  env: DeviceEnv,
): DeviceState {
  const progress = current.download as DownloadProgress;
  const read = current.current;
  if (current.bytes === null || hash !== expectedHash(progress)) {
    return failedAttempt(state, current, item, env);
  }
  if (read === null || current.device === null) {
    return pushConflictCopy(state, item, env, read?.revision ?? null);
  }
  const path = mergePath(state, item, read.path);
  return startJob(
    state,
    { ...current, stage: "merge", base: current.bytes, download: null, bytes: null },
    [
      {
        kind: "merge",
        input: { path, base: current.bytes, device: current.device, server: read.bytes },
      },
    ],
  );
}

/** Hands one effect result to the resolution job. */
export function onResolveResult(
  state: DeviceState,
  current: ResolveJob,
  value: unknown,
  env: DeviceEnv,
): DeviceState {
  const item = itemOf(state, current);
  if (item === null) return endJob(state);
  switch (current.stage) {
    case "read": {
      // The frozen bytes are gone: nothing can be pushed for this operation now.
      if (!(value instanceof Uint8Array)) return giveUp(state, item.operationId);
      const file = fileOf(item);
      if (file === null) return giveUp(state, item.operationId);
      return download(
        state,
        { ...current, stage: "current", device: value },
        currentDownload(file),
      );
    }
    case "current":
    case "base":
      return onTransfer(state, current, item, value, env);
    case "verify-current":
      return onCurrentVerified(state, current, item, value as ContentHash, env);
    case "verify-base":
      return onBaseVerified(state, current, item, value as ContentHash, env);
    case "merge": {
      const read = current.current;
      if (!isMerged(value) || read === null) {
        return pushConflictCopy(state, item, env, read?.revision ?? null);
      }
      const path = mergePath(state, item, read.path);
      return startJob(state, { ...current, stage: "validate", merged: value.content }, [
        { kind: "validate", path, content: value.content },
      ]);
    }
    case "validate": {
      const read = current.current;
      if (!isAccepted(value) || current.merged === null || read === null) {
        return pushConflictCopy(state, item, env, read?.revision ?? null);
      }
      return startJob(state, { ...current, stage: "hash" }, [
        { kind: "hash-content", bytes: current.merged },
      ]);
    }
    case "hash": {
      // The merged content is staged under the hash computed outside the step (FR-136).
      if (current.merged === null) return giveUp(state, item.operationId);
      const hash = value as ContentHash;
      return startJob(state, { ...current, stage: "stage", mergedHash: hash }, [
        { kind: "stage-content", hash, bytes: current.merged },
      ]);
    }
    case "stage": {
      const read = current.current;
      if (current.merged === null || current.mergedHash === null || read === null) {
        return giveUp(state, item.operationId);
      }
      return pushMerge(state, item, env, read.revision, {
        hash: current.mergedHash,
        size: current.merged.length,
      });
    }
    default:
      return current.stage satisfies never;
  }
}
