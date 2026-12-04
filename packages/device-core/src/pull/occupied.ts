/**
 * Rule 2a blocked items (FR-049 exception 2, machine-interface section 5.5, owner decision of
 * 2026-11-22).
 *
 * A server file the device holds at one path, whose new path a local file the device keeps
 * occupies, stays at its current local path marked `needsCurrent`. It gets a blocked item of its own
 * at that path, naming the occupied path in `targetPath`, so the user sees why its copy is out of
 * date. Such an item never stands for the local file at its path: a change to that file is recorded
 * as usual. The file is fetched again only once no file the device keeps is at the occupied path,
 * and the item is cleared when the file is written, moved or removed.
 */
import type {
  Binding,
  BlockedItem,
  DeviceStoreSnapshot,
  FileId,
  PathPolicy,
  VaultPath,
} from "@obsidockd/protocol";
import { isLive, neverHeld } from "../core.js";
import type { PlannedDeviceEffect } from "../effects.js";
import type { Draft } from "../mirror.js";
import { blockedCreateAt, queuedCreateAt } from "../queue/base-resolution.js";
import { bindingsAtKey, blockedOf, hasMissingItem } from "../tables.js";

/** True when the blocked item stands for the local file at `path` (FR-044, FR-049). */
export function blocksPath(item: BlockedItem, path: VaultPath): boolean {
  return item.path === path && item.targetPath === null;
}

/**
 * True when a local file the device keeps, other than `file`, is at `target`: another file it holds
 * there, or a file whose create is queued or was refused there. A file with a missing item is not
 * one: its local file is gone, and its binding only waits for the delete check or, when the delete
 * is held on the server (FR-074), for the owner (seeds 618 and 45).
 */
export function occupiedBy(
  store: Pick<DeviceStoreSnapshot, "bindings" | "queue" | "blocked" | "missing">,
  paths: Pick<PathPolicy, "canonicalKey">,
  file: FileId,
  target: VaultPath,
): boolean {
  const key = paths.canonicalKey(target);
  const absent = (b: Binding) => hasMissingItem(store.missing, b.fileId);
  return (
    bindingsAtKey(store.bindings, key).some(
      (b) => isLive(b) && b.fileId !== file && !neverHeld(b) && !absent(b),
    ) ||
    queuedCreateAt(store.queue, target) !== null ||
    blockedCreateAt(store.queue, store.blocked, target) !== null
  );
}

/**
 * Records that `binding`'s file stays at its path because a kept local file occupies `target`, and
 * returns the notice when the item is new. An item a refused operation of this file already holds
 * at that path is left as it is: it already reports the file. Another file's item there does not
 * stand in for this file's (decision AG).
 */
export function recordOccupied(
  draft: Draft,
  binding: Binding,
  target: VaultPath,
): PlannedDeviceEffect[] {
  // Only this file's own item at the path counts (decision AG): another file's item there reports
  // that file, not this one.
  const existing = blockedOf(draft.blocked(), binding.fileId).find((b) => b.path === binding.path);
  if (existing !== undefined) {
    if (existing.operationId !== null) return [];
    if (existing.targetPath === target) return [];
  }
  draft.putBlocked({
    path: binding.path,
    reason: "local-obstacle",
    fileId: binding.fileId,
    operationId: null,
    contentHash: null,
    targetPath: target,
  });
  return [
    {
      kind: "notify-user",
      code: "blocked-item",
      detail: { path: binding.path, file: binding.fileId, reason: "local-obstacle" },
    },
  ];
}

/** Clears the file's rule 2a item: the file was written, moved or removed. */
export function clearOccupied(draft: Draft, file: FileId): void {
  for (const item of blockedOf(draft.blocked(), file)) {
    if (item.targetPath !== null) draft.removeBlocked(item);
  }
}

/**
 * Ends the file's rule 2a items that name another path than `to`, the one the server holds the file
 * at by the entry just applied (seed 5759). Such an item names a path an earlier entry gave the
 * file, and left in place it holds the fetch back for as long as a kept file stands there. `to` is
 * null when the server holds the file nowhere. An item that belongs to a queued operation (decision
 * AG) is left alone.
 */
export function clearOccupiedOutdated(draft: Draft, file: FileId, to: VaultPath | null): void {
  for (const item of blockedOf(draft.blocked(), file)) {
    if (item.operationId === null && item.targetPath !== null && item.targetPath !== to) {
      draft.removeBlocked(item);
    }
  }
}

/**
 * Ends the file's rule 2a items that stand at another path than `path`, the one the file is now
 * bound at (seed 50). Such an item was recorded at the path the file was bound at before, and names
 * a path it waited for from there. A never-held file bound again where the server holds it waits at
 * that very path, where the occupying file's own item stands for it (owner decision B), so the old
 * item reports a blocked file at a path where none of this file is. An item at `path` itself and an
 * item that belongs to a queued operation (decision AG) are left alone.
 */
export function clearOccupiedElsewhere(draft: Draft, file: FileId, path: VaultPath): void {
  for (const item of blockedOf(draft.blocked(), file)) {
    if (item.operationId === null && item.targetPath !== null && item.path !== path) {
      draft.removeBlocked(item);
    }
  }
}
