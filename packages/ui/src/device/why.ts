/**
 * Why a name is not accepted, on the item it is about (specs/005-plugin-safety, S2 and S4).
 *
 * Answers (constitution X): What went wrong, and what do I do?
 *
 * The sentences come from the path rules, which the host asks. This package only puts them on the
 * items, as the note of each. An item that already says what a choice is doing keeps its own note.
 */
import type { GroupVm, ItemVm } from "./items.js";

export const WHY = {
  /** A file of the server that this device cannot hold: the rename happens where the file is. */
  renameElsewhere: (because: string, offered: string | null): string =>
    offered === null
      ? `${because} It stays on the server and on your other devices.`
      : `${because} It stays on the server and on your other devices. To have it here too, rename it on one of them, for example to "${offered}".`,
  /** A file of this device that is not accepted: the rename happens here. */
  renameHere: (because: string, offered: string | null): string =>
    offered === null ? because : `${because} A name that works everywhere: "${offered}".`,
} as const;

/** The same group, with the reason on each item it is known for. Keys are those of `itemKey`. */
export function withReasons(group: GroupVm, reasons: ReadonlyMap<string, string>): GroupVm {
  if (reasons.size === 0) return group;
  const told = (item: ItemVm): ItemVm => {
    const why = reasons.get(item.key);
    return why === undefined || item.note !== null ? item : { ...item, note: why };
  };
  return {
    ...group,
    items: group.items.map(told),
    sections: group.sections.map((section) => ({ ...section, items: section.items.map(told) })),
  };
}
