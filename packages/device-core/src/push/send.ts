/**
 * Sending sequenced requests (FR-014, FR-043, FR-058, FR-104).
 *
 * Before every send the device commits the new counter and the outstanding request in one
 * `device-commit`, then emits `send` (FR-058). At most one sequenced request is outstanding
 * (FR-014). A push that got no response is retried with the same operation IDs and a higher
 * counter, including after a restart, until a response arrives or a reconcile ends that duty
 * (FR-043). Each operation is built only from the fields its queue item froze (FR-019, FR-020).
 */
import {
  type BlockedItem,
  type ContentHash,
  type ContentRef,
  type Counter,
  type DeviceStoreSnapshot,
  type Operation,
  type OperationId,
  type PullRequest,
  type PushRequest,
  type QueueItem,
  type SequencedRequest,
  toCounter,
  toSafeCount,
  type VaultPath,
} from "@obsidockd/protocol";
import { changeWork, commitEffect, envelope, runEffects, storeOf } from "../core.js";
import type { PlannedDeviceEffect } from "../effects.js";
import { Draft } from "../mirror.js";
import {
  eachSendable,
  type FileKey,
  fileKey,
  filesAwaitingOwnMove,
  refsOf,
} from "../queue/base-resolution.js";
import { rowsThat } from "../row-index.js";
import { inlineContentLimits } from "../server-capabilities.js";
import { MAX_PUSH_OPERATIONS, PULL_INTERVAL_MS } from "../settings.js";
import type { Awaiting, DeviceState } from "../state.js";
import { bindingOfFile, QUEUE } from "../tables.js";

function content(
  hash: QueueItem["contentHash"],
  size: QueueItem["contentSize"],
): ContentRef | null {
  if (hash === null || size === null || size === undefined) return null;
  return { hash, size };
}

/** The wire form of a queue item, or null while any field it needs is still unresolved. */
export function operationOf(item: QueueItem): Operation | null {
  const base = { operationId: item.operationId, envelope: null } as const;
  const target = item.target;
  switch (item.kind) {
    case "create": {
      const ref = content(item.contentHash, item.contentSize);
      if (target.kind !== "path" || ref === null) return null;
      return { ...base, kind: "create", path: target.path, content: ref };
    }
    case "edit":
    case "conflict-copy": {
      const ref = content(item.contentHash, item.contentSize);
      if (target.kind !== "file" || item.base === null || ref === null) return null;
      return { ...base, kind: item.kind, file: target.file, base: item.base, content: ref };
    }
    case "merge": {
      const merged = content(item.contentHash, item.contentSize);
      const device = content(item.deviceVersionHash, item.deviceVersionSize);
      if (target.kind !== "file" || item.base === null || merged === null || device === null) {
        return null;
      }
      return {
        ...base,
        kind: "merge",
        file: target.file,
        base: item.base,
        deviceVersion: device,
        merged,
      };
    }
    case "delete":
      if (target.kind !== "file" || item.base === null) return null;
      return {
        ...base,
        kind: "delete",
        file: target.file,
        base: item.base,
        movedOutOfSyncedSet: item.movedOutOfSyncedSet,
      };
    case "move": {
      if (target.kind !== "members" || target.members.length !== 1) return null;
      const member = target.members[0];
      if (member === undefined || member.target.kind !== "file" || member.base === null) {
        return null;
      }
      return {
        ...base,
        kind: "move",
        file: member.target.file,
        base: member.base,
        toPath: member.toPath,
      };
    }
    case "folder-move": {
      if (target.kind !== "members" || target.members.length === 0) return null;
      const out: Extract<Operation, { kind: "folder-move" }>["members"] = [];
      for (const member of target.members) {
        if (member.target.kind !== "file" || member.base === null) return null;
        out.push({ file: member.target.file, base: member.base, toPath: member.toPath });
      }
      return { ...base, kind: "folder-move", members: out };
    }
    case "reconcile-offer":
      return null;
    default:
      return item.kind satisfies never;
  }
}

/**
 * Commits the counter and the outstanding request, then sends (FR-058). Matching starts at once,
 * because a response can arrive before the send's own result.
 */
function sendRequest(
  state: DeviceState,
  draft: Draft,
  request: SequencedRequest,
  operationIds: readonly OperationId[],
  extra: readonly PlannedDeviceEffect[],
  attach: readonly ContentHash[] = [],
): DeviceState {
  const counter = request.nonce.counter;
  draft.setState({
    ...draft.state,
    counter,
    outstanding: { counter, kind: request.kind, operationIds: [...operationIds] },
  });
  const awaiting: Awaiting = { counter, kind: request.kind };
  return runEffects({ ...state, awaiting, pendingResponse: null }, [
    ...commitEffect(draft.transaction()),
    attach.length === 0 ? { kind: "send", request } : { kind: "send", request, attach },
    ...extra,
  ]);
}

/**
 * The contents this push carries inside it (`PushRequest.contents`): of each operation that was not
 * yet answered `content-missing` (an operation that was has its content uploaded), every content
 * the server's limit for one content allows, each once, while the push stays inside the server's
 * limit for all of them. Content some bound file has as its base is left out, because the server
 * holds it. Empty unless the server said it takes content inside a push.
 */
function attachedContents(state: DeviceState, items: readonly QueueItem[]): ContentHash[] {
  const limits = inlineContentLimits(state);
  if (limits === null) return [];
  const refs: ContentRef[] = [];
  for (const item of items) {
    if (item.status === "deferred") continue;
    const main = content(item.contentHash, item.contentSize);
    if (main !== null) refs.push(main);
    const device = content(item.deviceVersionHash, item.deviceVersionSize);
    if (device !== null) refs.push(device);
  }
  if (refs.every((ref) => ref.size > limits.maxContentBytes)) return [];
  const held = new Set<ContentHash>();
  for (const binding of storeOf(state).bindings) held.add(binding.baseHash);
  const out: ContentHash[] = [];
  let total = 0;
  for (const { hash, size } of refs) {
    if (size > limits.maxContentBytes || held.has(hash)) continue;
    if (total + size > limits.maxRequestBytes) continue;
    held.add(hash);
    total += size;
    out.push(hash);
  }
  return out;
}

function nextCounter(store: DeviceStoreSnapshot): Counter {
  return toCounter(store.state.counter + 1n);
}

/**
 * The items a push carries now: the outstanding push again in full, or the first
 * `MAX_PUSH_OPERATIONS` sendable items in queue order. The rest follow in later pushes.
 */
export function pushBatch(
  state: DeviceState,
  mode: "retry" | "start" | "queued",
  most = MAX_PUSH_OPERATIONS,
): QueueItem[] {
  const store = storeOf(state);
  const outstanding = store.state.outstanding;
  if (mode === "retry" && outstanding?.kind === "push") {
    // FR-043: the same operation IDs, and only those, in their recorded order.
    const ids = new Set(outstanding.operationIds);
    return store.queue.filter((item) => ids.has(item.operationId));
  }
  const only = mode === "start" ? new Set(state.work.startOps) : undefined;
  // An item whose wire form cannot be built yet is not sendable: counting it would choose a send
  // that sends nothing while other work, such as an upload, waits (machine-interface 5.3). It still
  // holds back later items on its files, which `sendableItems` decides before this filter.
  // An item behind the device's own acknowledged move waits for the move's entry only while a pull
  // that brings it is due, outstanding or being applied, so the wait never stops the device.
  const pulling = state.work.pullDue || state.awaiting?.kind === "pull" || state.page !== null;
  const sendable = eachSendable(store.queue, {
    arriving: arrivingFiles(store.blocked),
    arrivingHolds: arrivingContent(store),
    deletedAt: pathsOfDeletes(store),
    // FR-043: every operation queued when the app started is retried, a deferred one included.
    deferredDue: mode === "start" || state.work.deferredRetryDue,
    uploads: state.work.uploads,
    ...(pulling
      ? { awaitingOwnMove: filesAwaitingOwnMove(store.bindings, store.state.cursor) }
      : {}),
    ...(only === undefined ? {} : { only }),
  });
  const out: QueueItem[] = [];
  for (const item of sendable) {
    if (operationOf(item) !== null) out.push(item);
    if (out.length >= most) break;
  }
  return out;
}

/** The files a rule 2a item reports, by the occupied path the server has each at. */
function arrivingFiles(blocked: readonly BlockedItem[]): Map<VaultPath, Set<FileKey>> {
  const out = new Map<VaultPath, Set<FileKey>>();
  for (const item of blocked) {
    if (item.fileId === null || item.targetPath === null) continue;
    const files = out.get(item.targetPath) ?? new Set<FileKey>();
    files.add(fileKey(item.fileId));
    out.set(item.targetPath, files);
  }
  return out;
}

/** The content each file a rule 2a item reports is bound with (`SendOptions.arrivingHolds`). */
function arrivingContent(store: DeviceStoreSnapshot): Map<FileKey, ContentHash> {
  const out = new Map<FileKey, ContentHash>();
  for (const { fileId, targetPath } of store.blocked) {
    if (fileId === null || targetPath === null) continue;
    const binding = bindingOfFile(store.bindings, fileId);
    if (binding === undefined || binding.tombstone === true) continue;
    out.set(fileKey(fileId), binding.baseHash);
  }
  return out;
}

/** Where each bound file a queued delete names is (`SendOptions.deletedAt`). */
function pathsOfDeletes(store: DeviceStoreSnapshot): Map<FileKey, VaultPath> {
  const out = new Map<FileKey, VaultPath>();
  for (const item of rowsThat(store.queue, QUEUE, "delete")) {
    for (const ref of refsOf(item)) {
      const binding = ref.kind === "file" ? bindingOfFile(store.bindings, ref.file) : undefined;
      if (binding === undefined || binding.tombstone === true) continue;
      out.set(fileKey(binding.fileId), binding.path);
    }
  }
  return out;
}

/** Sends a push of `items`. Every item becomes `sent` in the commit that records the counter. */
export function sendPush(state: DeviceState, items: readonly QueueItem[]): DeviceState {
  const store = storeOf(state);
  const draft = new Draft(store);
  const operations: Operation[] = [];
  const ids: OperationId[] = [];
  const sent: QueueItem[] = [];
  for (const item of items) {
    const operation = operationOf(item);
    if (operation === null) continue;
    operations.push(operation);
    ids.push(item.operationId);
    sent.push(item);
    if (item.status !== "sent") draft.putItem({ ...item, status: "sent" });
  }
  if (operations.length === 0) {
    // Nothing could be built, so the stale outstanding record is dropped rather than retried forever.
    if (store.state.outstanding?.kind === "push") {
      draft.setState({ ...draft.state, outstanding: null });
      return runEffects(state, commitEffect(draft.transaction()));
    }
    return state;
  }
  const counter = nextCounter(store);
  const request: PushRequest = { ...envelope(state, "push", counter), kind: "push", operations };
  const startOps = state.work.startOps.filter((id) => !ids.includes(id));
  const attach = attachedContents(state, sent);
  return sendRequest(changeWork(state, { startOps }), draft, request, ids, [], attach);
}

/**
 * Sends a pull from the cursor. The pull timer restarts when a pull is sent, never when its
 * response arrives (FR-057), so the send is followed by `schedule-timer`.
 */
export function sendPull(state: DeviceState, memberOffset: number | null): DeviceState {
  const store = storeOf(state);
  const draft = new Draft(store);
  const counter = nextCounter(store);
  const request: PullRequest = {
    ...envelope(state, "pull", counter),
    kind: "pull",
    memberOffset,
    pageSize: null,
  };
  const timer: PlannedDeviceEffect = {
    kind: "schedule-timer",
    purpose: "periodic-pull",
    delayMs: toSafeCount(PULL_INTERVAL_MS),
  };
  return sendRequest(changeWork(state, { pullDue: false }), draft, request, [], [timer]);
}
