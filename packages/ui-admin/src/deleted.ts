/**
 * The deleted files of a vault, and what a restore of some of them did (spec 007).
 *
 * Answers (constitution X): Is my data safe? Can I undo this?
 *
 * A restore puts a file back where it was, as a new version. It never writes over a file: where the
 * place is taken, the file comes back under another name, and the result names both.
 */
import {
  type BadgeVm,
  bytes,
  type Clock,
  plural,
  relative,
  type StateText,
  type TimeText,
  type Tone,
} from "@obsidockd/ui";
import { REFUSAL, UNKNOWN_REFUSAL } from "./text.js";

export const DELETED_SORTS = ["newest", "oldest", "name", "largest"] as const;
export type DeletedSort = (typeof DELETED_SORTS)[number];

export const DELETED_SORT_WORDS: Readonly<Record<DeletedSort, string>> = {
  newest: "Deleted last",
  oldest: "Deleted first",
  name: "Name",
  largest: "Largest",
};

export interface DeletedFileFacts {
  readonly id: string;
  readonly path: string;
  /** The delete the page shows. A restore names it, so a file changed since is looked at again. */
  readonly base: string;
  readonly deletedAt: number | null;
  /** Null: no device made the delete, or the device is gone from the list. */
  readonly deviceName: string | null;
  /** Where the delete came from, as the server names it: `device`, `web`, `server-disk`. */
  readonly origin?: string | null;
  readonly sizeBytes: number | null;
  /** False: the content is no longer kept, so nothing can be put back. */
  readonly restorable: boolean;
}

export interface DeletedRowVm {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly folder: string;
  readonly deleted: TimeText | null;
  /** "Deleted 3 days ago by Phone", as one sentence for a screen reader. */
  readonly about: string;
  readonly by: string;
  readonly size: string;
  readonly restorable: boolean;
  /** Why it can't be restored, or null. */
  readonly off: string | null;
}

export const DELETED = {
  title: "Deleted files",
  lead: "Every deleted file is kept here. A restore puts it back where it was, as a new version, on every device.",
  empty:
    "No deleted files. When a file is deleted on a device or on this page, it shows up here and can be restored.",
  noMatch: (find: string): string =>
    `No deleted file matches "${find}". Try a part of its name or folder.`,
  notKept: "Its content is no longer kept, so it can't be restored.",
  paused: "Sync is paused. Nothing is restored until it goes on.",
  chooseFirst: "Select one or more files first.",
  busy: "Another restore is running. Wait until it has ended.",
  count: (shown: number, total: number): string =>
    shown >= total
      ? plural(total, "{n} deleted file", "{n} deleted files")
      : `${plural(shown, "{n}", "{n}")} of ${plural(total, "{n} deleted file", "{n} deleted files")} shown`,
  selected: (n: number, size: number): string =>
    plural(n, `{n} file selected, ${bytes(size)}`, `{n} files selected, ${bytes(size)}`),
  restore: (n: number): string => (n <= 1 ? "Restore" : plural(n, "Restore", "Restore {n} files")),
  restoring: (done: number, total: number): string =>
    total <= 1
      ? "Restoring…"
      : `Restoring ${plural(done, "{n}", "{n}")} of ${plural(total, "{n}", "{n}")}…`,
  keys: "Space selects a line. Shift selects a range. Enter opens the file's history.",
} as const;

/** Who deleted a file, when it was no device that is still in the list. */
const DELETED_BY: Readonly<Record<string, string>> = {
  device: "a device that was removed",
  web: "the admin page",
  api: "another app",
};

export function deletedRowModel(file: DeletedFileFacts, clock: Clock): DeletedRowVm {
  const at = file.path.lastIndexOf("/") + 1;
  const deleted = file.deletedAt === null ? null : relative(file.deletedAt, clock);
  const by = file.deviceName ?? DELETED_BY[file.origin ?? ""] ?? "the server";
  const when = deleted === null ? "at a time that was not recorded" : deleted.shown;
  return {
    id: file.id,
    path: file.path,
    name: file.path.slice(at),
    folder: file.path.slice(0, at),
    deleted,
    by,
    about: `Deleted ${when} by ${by}`,
    size: file.sizeBytes === null ? "Size not known" : bytes(file.sizeBytes),
    restorable: file.restorable,
    off: file.restorable ? null : DELETED.notKept,
  };
}

export type RestoreKind = "restored" | "restored-elsewhere" | "not-restored";

export interface RestoreResultFacts {
  readonly id: string;
  /** Where the file was. Null: the server did not find the file at all. */
  readonly path: string | null;
  readonly kind: RestoreKind;
  /** Its new name, when its place was taken. */
  readonly restoredAs: string | null;
  /** Why not, as the server said it. */
  readonly reason: string | null;
}

/** Why a file was not restored. The reasons the core gives are worded in `REFUSAL`. */
const NOT_RESTORED: Readonly<Record<string, string>> = {
  "not-deleted": "It is no longer deleted: it was restored already.",
  "unknown-target": "It is no longer in the list.",
  "not-committed": "It changed after this list was loaded.",
  "content-unavailable": "Its content is no longer kept.",
  "server-held": "Sync is paused.",
  "not-started": "The server was stopping.",
  "no-answer": "The server gave no answer, so it is not known whether it was restored.",
  "copy-path-exhausted": "Its place is taken, and the server found no free name beside it.",
};

export function notRestoredWords(reason: string | null): string {
  const known = NOT_RESTORED[reason ?? ""];
  if (known !== undefined) return known;
  return (REFUSAL[reason ?? ""] ?? UNKNOWN_REFUSAL).what;
}

export interface RestoreSummaryVm extends StateText {
  readonly tone: Tone;
  readonly badge: BadgeVm;
  /** One short sentence: what a toast says. */
  readonly title: string;
  /** Files that came back under another name: where each was, and its name now. */
  readonly elsewhere: readonly { readonly path: string; readonly restoredAs: string }[];
  /** Files that did not come back, each with its reason. */
  readonly failed: readonly { readonly path: string; readonly why: string }[];
}

/** What a restore of some files did. Never rounded up: each group is counted as it is. */
export function restoreSummary(results: readonly RestoreResultFacts[]): RestoreSummaryVm {
  const back = results.filter((r) => r.kind !== "not-restored");
  const elsewhere = results.flatMap((r) =>
    r.kind === "restored-elsewhere" && r.restoredAs !== null
      ? [{ path: r.path ?? "a file", restoredAs: r.restoredAs }]
      : [],
  );
  const failed = results
    .filter((r) => r.kind === "not-restored")
    .map((r) => ({ path: r.path ?? "A file", why: notRestoredWords(r.reason) }));
  const total = results.length;
  const all = failed.length === 0;
  const none = back.length === 0;
  const title = all
    ? plural(total, "{n} file restored.", "{n} files restored.")
    : none
      ? plural(total, "The file was not restored.", "None of the {n} files was restored.")
      : `${plural(back.length, "{n}", "{n}")} of ${plural(total, "{n} file", "{n} files")} restored. ${plural(failed.length, "{n} was not.", "{n} were not.")}`;
  const moved =
    elsewhere.length === 0
      ? ""
      : plural(
          elsewhere.length,
          " {n} came back under another name, because another file has its place now. Nothing was written over.",
          " {n} came back under another name, because other files have their places now. Nothing was written over.",
        );
  return {
    tone: all ? "good" : "attention",
    badge: all
      ? { tone: "good", icon: "circle-check", word: "Restored" }
      : {
          tone: "attention",
          icon: "triangle-alert",
          word: none ? "Not restored" : "Partly restored",
        },
    title,
    elsewhere,
    failed,
    what: `${title}${moved}`,
    safe: none
      ? "Nothing was changed."
      : "Each restored file is a new version on top of its history. Devices get it the next time they sync.",
    todo: all
      ? "Nothing to do. To take a restore back, delete the file again."
      : "Look at the reasons below. The files that were not restored are still in the list.",
  };
}
