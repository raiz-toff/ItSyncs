import type { JournalEntryKind } from "@obsidockd/protocol";

export const HISTORY_KINDS: readonly JournalEntryKind[] = [
  "edit",
  "merge",
  "conflict-copy",
  "move",
  "restore",
  "hold-resolved",
  "conflict-note",
  "revival",
  "server-disk",
  "folder-move",
  "create",
];
