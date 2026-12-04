/**
 * A missing file follows the server's path (FR-041, FR-119, owner decision F of 2026-11-22).
 *
 * A bound file that disappeared without a vault delete event has a missing item and no local file.
 * When a pulled entry or an acknowledgement then names another current path for it, there is no
 * local file to move, so the binding and its missing item move to that path in the same commit.
 * The binding never stays at a path the server has given up: another file the server places there
 * would otherwise share the path with it, and its bytes would be taken for this file's. A file the
 * user moved again since (FR-050), or whose new path a file the device keeps occupies, stays where
 * it is. Missing items of a held delete are left as they are (SP-247).
 */
import type { Binding, VaultPath } from "@obsidockd/protocol";
import type { Draft } from "../mirror.js";
import type { DeviceState } from "../state.js";
import { missingOf } from "../tables.js";
import { occupiedBy } from "./occupied.js";

/** True when the file has a missing item that no held delete explains. */
export function isMissing(draft: Draft, binding: Binding): boolean {
  return missingOf(draft.missing(), binding.fileId)?.holdId === null;
}

/**
 * The binding of a missing file rebound at `to`, with its missing item moved there too, or null
 * when it stays: it is not missing, is already there, or `to` is occupied.
 */
export function followMissing(
  draft: Draft,
  state: DeviceState,
  binding: Binding,
  to: VaultPath,
): Binding | null {
  if (!isMissing(draft, binding) || to === binding.path) return null;
  const paths = state.settings.paths;
  const store = {
    bindings: draft.bindings(),
    queue: draft.queue(),
    blocked: draft.blocked(),
    missing: draft.missing(),
  };
  if (occupiedBy(store, paths, binding.fileId, to)) return null;
  draft.putMissing({ fileId: binding.fileId, path: to, holdId: null });
  draft.putFollowedMissing(binding.fileId);
  return { ...binding, path: to, canonicalKey: paths.canonicalKey(to), pending: null };
}
