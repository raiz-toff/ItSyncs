/**
 * A conflict copy of a file whose move the server already refused for its path (FR-030, FR-044,
 * 2026-11-22).
 *
 * While a path refusal stands, the device keeps the file where the user put it (owner decision B2).
 * When a later operation on the file ends as `conflict-copy`, the local bytes at that path become
 * the copy, so the original no longer has the user's bytes there and its refused move has nothing
 * left to keep in place. The refusal ends: its items and the refused moves leave the store, and the
 * original is bound at the path the server holds it at and fetched there, as a copied original
 * whose move follows the copy is (decision C). The copy goes where the server holds it: the device
 * cannot tell whether the refused path is free on the server, so it invents no second move there.
 */
import type { FileId, QueueItem, Seq, VaultPath } from "@obsidockd/protocol";
import { isLive } from "../core.js";
import type { Draft } from "../mirror.js";
import { isPathRefusalItem, refusedPathStands } from "../queue/record.js";
import type { DeviceState } from "../state.js";

/** The member of a blocked move or folder move that moves `file`, if `item` is one. */
function refusedMemberOf(item: QueueItem, file: FileId) {
  if (item.status !== "blocked" || item.target.kind !== "members") return undefined;
  if (item.kind !== "move" && item.kind !== "folder-move") return undefined;
  return item.target.members.find((m) => m.target.kind === "file" && m.target.file === file);
}

/**
 * Ends the standing path refusal of `file`, whose local content has just become a conflict copy.
 * The original is rebound at the path its earliest refused move moved it from, the last path the
 * server is known to have held it at, with no content held there, so it is fetched (data-model 3.2,
 * `neverHeld`). The server may have moved it since: while the refusal stood the device kept the file
 * where the user put it and took no path from the entries it pulled. So a held file standing at that
 * path does not keep it from being fetched where the server holds it (decision AR; seed 5523). When
 * the server still holds it there, the fetch leaves it waiting for the path (rule 2a). A refused
 * folder move keeps its other members. Does nothing when no path refusal stands. Returns the paths
 * the items stood at: content saved there while they stood was withheld and not recorded (FR-044,
 * decision AM), so the caller reads them again (seed 1210).
 */
export function endRefusalOfCopied(draft: Draft, state: DeviceState, file: FileId): VaultPath[] {
  const binding = draft.binding(file);
  if (binding === null || !isLive(binding) || !refusedPathStands(draft, file)) return [];
  let from: VaultPath | null = null;
  let earliest: number | null = null;
  for (const item of draft.queue()) {
    const member = refusedMemberOf(item, file);
    if (member === undefined || item.target.kind !== "members") continue;
    if (member.derivedFromPath !== null && (earliest === null || item.position < earliest)) {
      from = member.derivedFromPath;
      earliest = item.position;
    }
    const rest = item.target.members.filter((m) => m !== member);
    if (rest.length === 0) draft.removeItem(item.operationId);
    else draft.putItem({ ...item, target: { kind: "members", members: rest } });
  }
  const cleared: VaultPath[] = [];
  for (const item of draft.blocked()) {
    if (item.fileId !== file || !isPathRefusalItem(item)) continue;
    draft.removeBlocked(item);
    cleared.push(item.path);
  }
  const path = from ?? binding.path;
  draft.putBinding({
    ...binding,
    path,
    canonicalKey: state.settings.paths.canonicalKey(path),
    needsCurrent: true,
    lastAck: null,
    heldContentSeq: 0n as Seq,
    localPathOnly: true,
  });
  return cleared;
}
