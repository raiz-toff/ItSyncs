/**
 * The end of a file's binding as a tombstone (data-model 3.2).
 *
 * A tombstone exists so that an entry the device already applied is not applied again, and so that
 * an entry carrying the revision the device itself acknowledged is not taken for another device's
 * change: the entries of a page the cursor has not yet passed are the ones that could name the
 * file. Every such entry has a sequence above the cursor, so once the cursor is at or above all
 * three sequences a tombstone stands for (`appliedSeq`, `heldContentSeq` and the acknowledgement's
 * sequence) it protects nothing: no entry the pull can still deliver is at or below them, and an
 * entry above them names the file as a new one either way. Tombstones end at the end of a page
 * (`pull/pages.ts`), so one written after the cursor has passed would stay for good, and a path
 * another file holds would keep reading as taken by a file the server no longer has.
 */
import type { Binding, JournalPosition, QueueItem, VaultPath } from "@obsidockd/protocol";
import type { Draft } from "../mirror.js";
import { fileKey, itemsOnKey } from "../queue/base-resolution.js";
import { clearRefusalsOfDeletedFile } from "../queue/record.js";
import { exclusionOf } from "../tables.js";

/** True when `cursor` is at or above every sequence the tombstone of `binding` stands for. */
export function tombstonePassed(cursor: JournalPosition | null, binding: Binding): boolean {
  if (cursor === null) return false;
  return (
    binding.appliedSeq <= cursor.seq &&
    binding.heldContentSeq <= cursor.seq &&
    (binding.lastAck === null || binding.lastAck.seq <= cursor.seq)
  );
}

/**
 * FR-068, owner decisions P and AB (seeds 203, 488, 569, 580, 640): the binding that ends was the
 * only record of the path the device held the file at. A queued edit, merge or conflict copy of the
 * file keeps it as `lastPath`, so a reconcile that freezes the queue offers its content there
 * (`pathOf` in cold-start/triggers.ts). Without it the item has no path, is left out of the offers
 * and is discarded with the old queue.
 */
export function rememberPathOfQueuedContent(
  draft: Draft,
  queue: readonly QueueItem[],
  binding: Binding,
): void {
  for (const item of itemsOnKey(queue, fileKey(binding.fileId))) {
    if (item.target.kind !== "file" || item.target.file !== binding.fileId) continue;
    if (item.kind !== "edit" && item.kind !== "merge" && item.kind !== "conflict-copy") continue;
    draft.putItem({ ...item, lastPath: binding.path });
  }
}

/**
 * Decision AV (2026-11-26): a tombstone that ends with no exclusion record for its file is a file
 * a pulled delete (or the device's own acknowledged delete) removed. Its own blocked items and the
 * refused operations behind them end with it (`clearRefusalsOfDeletedFile`). A file that left the
 * synced set keeps an exclusion record and is not one. Returns the paths to read again.
 */
export function endOfTombstone(
  draft: Draft,
  queue: readonly QueueItem[],
  binding: Binding,
): VaultPath[] {
  rememberPathOfQueuedContent(draft, queue, binding);
  if (exclusionOf(draft.exclusions(), binding.fileId) !== undefined) return [];
  return clearRefusalsOfDeletedFile(draft, binding.fileId);
}

/**
 * Ends `ended`, the binding with its tombstone values set, as a tombstone, or at once when the cursor
 * has already passed everything the tombstone waits for. `pulledDelete` says a pulled delete ended
 * it, so the file's refusal items end with it (decision AV). Returns the paths to read again.
 */
export function putTombstone(draft: Draft, ended: Binding, pulledDelete = false): VaultPath[] {
  if (!tombstonePassed(draft.state.cursor, ended)) {
    draft.putBinding(ended);
    return [];
  }
  let paths: VaultPath[] = [];
  if (pulledDelete) paths = endOfTombstone(draft, draft.queue(), ended);
  else rememberPathOfQueuedContent(draft, draft.queue(), ended);
  draft.removeBinding(ended.fileId);
  return paths;
}
