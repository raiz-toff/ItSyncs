/**
 * The file history list: every entry of one file, newest on top. Both surfaces use it.
 *
 * Answers (constitution X): Is my data safe? Can I undo this?
 *
 * A journal entry has no time and no device name today, and whether its content is still kept is
 * the store's to say. Each is null when it is not known, and nothing is offered on a guess.
 */
import type { JournalEntryKind, RevisionOrigin } from "@obsidockd/protocol";
import { bytes, type Clock, dayText, exact, type TimeText } from "./format.js";
import { type IconName, icon } from "./icons.js";
import {
  actionsView,
  type ButtonVm,
  badgeView,
  button,
  type ConfirmVm,
  type EmptyVm,
  emptyView,
  fileView,
  rowButtonView,
  rowView,
  timeView,
} from "./parts.js";
import { h, type VElement } from "./tree.js";

export interface HistoryEntryFacts {
  readonly id: string;
  readonly kind: JournalEntryKind;
  readonly origin: RevisionOrigin;
  /** The name of the device the change came from. */
  readonly deviceName: string | null;
  readonly atMs: number | null;
  readonly sizeBytes: number | null;
  readonly fromPath: string | null;
  readonly toPath: string | null;
  /** The revision a restore names. Null for an entry with no content of its own. */
  readonly revision: string | null;
  readonly current: boolean;
  /** Whether the content is still kept. Null when it is not known. */
  readonly contentKept: boolean | null;
}

export interface HistoryFacts {
  readonly clock: Clock;
  readonly path: string | null;
  readonly deleted: boolean;
  readonly sizeBytes: number | null;
  readonly entries: readonly HistoryEntryFacts[];
  readonly moreToLoad: boolean;
  /** Why restoring is not possible now, such as a sync pause. */
  readonly restoreOff: string | null;
}

export interface HistoryEntryVm {
  readonly id: string;
  readonly icon: IconName;
  readonly label: string;
  /** Who or what made it, in a few words. */
  readonly from: string;
  readonly text: string;
  readonly time: TimeText | null;
  readonly size: string | null;
  readonly current: boolean;
  readonly gone: boolean;
  readonly buttons: readonly ButtonVm[];
}

export interface HistoryVm {
  readonly title: string;
  readonly file: string | null;
  readonly deleted: boolean;
  readonly size: string | null;
  readonly note: string | null;
  readonly days: readonly { readonly day: string; readonly entries: readonly HistoryEntryVm[] }[];
  readonly empty: EmptyVm | null;
  readonly more: ButtonVm | null;
}

const TIME_NOT_KNOWN = "Time not recorded";

const KIND: Readonly<
  Record<JournalEntryKind, { readonly icon: IconName; readonly label: string }>
> = {
  create: { icon: "file-plus", label: "Created" },
  edit: { icon: "pencil", label: "Edited" },
  merge: { icon: "git-merge", label: "Auto-merged" },
  "conflict-copy": { icon: "files", label: "Conflict copy made" },
  revival: { icon: "undo-2", label: "Brought back" },
  move: { icon: "arrow-right-left", label: "Moved or renamed" },
  "folder-move": { icon: "arrow-right-left", label: "Folder moved" },
  delete: { icon: "trash-2", label: "Deleted" },
  "conflict-note": { icon: "undo-2", label: "Delete not applied" },
  "hold-resolved": { icon: "undo-2", label: "Delete cancelled" },
  restore: { icon: "undo-2", label: "Restored" },
  "server-disk": { icon: "hard-drive", label: "Changed in the server folder" },
};

/** Where a change came from, as a name. */
export function originName(entry: Pick<HistoryEntryFacts, "origin" | "deviceName">): string {
  switch (entry.origin) {
    case "device":
      return entry.deviceName ?? "a device";
    case "server-disk":
      return "the server folder";
    case "web":
      return "the admin page";
    case "api":
      return "another app";
    case "restore":
      return "a restore";
    default:
      return entry.origin satisfies never;
  }
}

function textOfEntry(e: HistoryEntryFacts): string {
  const from = originName(e);
  const moved = e.fromPath !== null && e.toPath !== null;
  switch (e.kind) {
    case "create":
      return `Created by ${from}.`;
    case "edit":
      return `Edited by ${from}.`;
    case "merge":
      return `A change from ${from} was combined with another version. The version before it is in this list.`;
    case "conflict-copy":
      return `A version from ${from} was kept as a conflict copy.`;
    case "revival":
      return `Brought back by a change from ${from}.`;
    case "move":
      return moved
        ? `From "${e.fromPath}" to "${e.toPath}", by ${from}. The content did not change.`
        : `Moved or renamed by ${from}. The content did not change.`;
    case "folder-move":
      return moved
        ? `Moved with its folder from "${e.fromPath}" to "${e.toPath}", by ${from}. The content did not change.`
        : `Moved with its folder by ${from}. The content did not change.`;
    case "delete":
      return `Deleted by ${from}.`;
    case "conflict-note":
      return `A delete from ${from} was not applied, because the file had changed. The file was kept.`;
    case "hold-resolved":
      return "The owner restored the file. The delete was cancelled and nothing was deleted.";
    case "restore":
      return "The owner put an earlier version back. No version was removed.";
    case "server-disk":
      return "Changed directly in the server folder.";
    default:
      return e.kind satisfies never;
  }
}

const NOTE_ONLY: readonly JournalEntryKind[] = ["conflict-note", "hold-resolved"];
const PATH_ONLY: readonly JournalEntryKind[] = ["move", "folder-move"];

function entryVm(e: HistoryEntryFacts, facts: HistoryFacts): HistoryEntryVm {
  const { icon: name, label } = KIND[e.kind];
  const gone = e.contentKept === false;
  const hasContent =
    e.revision !== null && !NOTE_ONLY.includes(e.kind) && !PATH_ONLY.includes(e.kind);
  const buttons: ButtonVm[] = [];
  // Only content known to be kept can be looked at or restored.
  if (hasContent && e.contentKept === true && e.revision !== null && e.kind !== "delete") {
    buttons.push(button("View", { kind: "view-version", target: e.revision }));
    if (!e.current) {
      buttons.push(
        button("Compare with current", { kind: "compare-version", target: e.revision }),
        {
          ...button(
            "Restore this version",
            { kind: "ask-restore-version", target: e.revision },
            "plain",
            facts.restoreOff,
          ),
          short: "Restore",
        },
      );
    }
  }
  return {
    id: e.id,
    icon: name,
    label,
    from: originName(e),
    text: gone ? `${textOfEntry(e)} This version's content is no longer kept.` : textOfEntry(e),
    time: e.atMs === null ? null : exact(e.atMs, facts.clock),
    size: e.sizeBytes === null ? null : bytes(e.sizeBytes),
    current: e.current,
    gone,
    buttons,
  };
}

/** The note under a deleted file's name, from the newest kept version. */
function deletedNote(facts: HistoryFacts): string | null {
  if (!facts.deleted) return null;
  return facts.entries.some((e) => e.contentKept === true && e.revision !== null)
    ? "This file is deleted. A version below is still kept and can be restored."
    : "This file is deleted. It is not known whether a version is still kept. The owner can look on the admin page.";
}

export function historyModel(facts: HistoryFacts): HistoryVm {
  const days: { day: string; entries: HistoryEntryVm[] }[] = [];
  for (const e of facts.entries) {
    const day = e.atMs === null ? TIME_NOT_KNOWN : dayText(e.atMs, facts.clock);
    const last = days.at(-1);
    const vm = entryVm(e, facts);
    if (last?.day === day) last.entries.push(vm);
    else days.push({ day, entries: [vm] });
  }
  return {
    title: facts.path ?? "History",
    file: facts.path,
    deleted: facts.deleted,
    size: facts.sizeBytes === null ? null : bytes(facts.sizeBytes),
    note: deletedNote(facts),
    days,
    empty:
      facts.path === null
        ? { text: "Choose a file to see its history.", button: null }
        : facts.entries.length === 0
          ? { text: "No history was found for this file.", button: null }
          : null,
    more: facts.moreToLoad ? button("Show older versions", { kind: "load-more" }) : null,
  };
}

/** Restoring adds a version. Nothing is removed. */
export function restoreVersionModel(
  path: string,
  when: string | null,
  revision: string,
): ConfirmVm {
  return {
    id: "restore-version",
    title:
      when === null
        ? `Restore an earlier version of "${path}"?`
        : `Restore "${path}" to the version of ${when}?`,
    body: [
      "The earlier version becomes the newest one. Nothing is removed from the history.",
      "If the file changed while you were looking, that change is kept too.",
    ],
    safe: button("Cancel", { kind: "close" }, "plain"),
    act: button("Restore this version", { kind: "restore-version", target: revision }, "main"),
  };
}

function entryView(vm: HistoryEntryVm): VElement {
  const restore = vm.buttons.find((b) => b.action.kind === "ask-restore-version") ?? null;
  const others = vm.buttons.filter((b) => b !== restore);
  const when = vm.time === null ? TIME_NOT_KNOWN : vm.time.exact;
  const row = rowView({
    key: vm.id,
    icons: [icon(vm.icon)],
    title: [
      vm.label,
      vm.current ? badgeView({ tone: "good", icon: "circle-check", word: "Current" }) : null,
      vm.gone ? badgeView({ tone: "quiet", icon: "x", word: "No longer kept" }) : null,
    ],
    sub: [
      vm.time === null ? h("span", {}, TIME_NOT_KNOWN) : timeView(vm.time),
      h("span", {}, vm.from),
      vm.size === null ? null : h("span", {}, vm.size),
    ],
    end: null,
    act: restore === null ? null : rowButtonView(restore, `, ${when}`),
    more: [h("p", { class: "itsyncs-text" }, vm.text), actionsView(others)],
  });
  const extra = `${vm.current ? " is-current" : ""}${vm.gone ? " is-gone" : ""}`;
  return { ...row, attrs: { ...row.attrs, class: `${row.attrs.class} itsyncs-entry${extra}` } };
}

/** A line for each version, newest on top. Each earlier one has one action: to put it back. */
export function historyView(vm: HistoryVm): VElement {
  const reasons = new Set(
    vm.days.flatMap((d) => d.entries.flatMap((e) => e.buttons.flatMap((b) => b.off ?? []))),
  );
  return h(
    "section",
    { class: "itsyncs-history", "aria-labelledby": "history-title" },
    h(
      "div",
      { class: "itsyncs-history-head" },
      h(
        "h2",
        { id: "history-title", class: "itsyncs-history-title" },
        vm.file === null ? vm.title : fileView(vm.file),
      ),
      vm.deleted ? badgeView({ tone: "quiet", icon: "trash-2", word: "Deleted" }) : null,
      vm.size === null ? null : h("span", { class: "itsyncs-time" }, vm.size),
    ),
    vm.note === null ? null : h("p", { class: "itsyncs-reason" }, vm.note),
    [...reasons].map((reason) => h("p", { class: "itsyncs-reason" }, reason)),
    vm.days.map(({ day, entries }) => [
      h("h3", { class: "itsyncs-day" }, day),
      h("ol", { class: "itsyncs-rows itsyncs-entries" }, entries.map(entryView)),
    ]),
    vm.empty === null ? null : emptyView(vm.empty),
    actionsView(vm.more === null ? [] : [vm.more]),
  );
}

/** While the server is asked for a file's history: the file, the words, and the shape of the list. */
export function historyWaitView(path: string): VElement {
  return h(
    "section",
    { class: "itsyncs-history", "aria-labelledby": "history-title" },
    h(
      "div",
      { class: "itsyncs-history-head" },
      h("h2", { id: "history-title", class: "itsyncs-history-title" }, fileView(path)),
    ),
    h("p", { class: "itsyncs-reason", role: "status" }, HISTORY.loading),
    h(
      "div",
      { class: "itsyncs-skeleton", "aria-hidden": "true" },
      Array.from({ length: 3 }, () => h("div", { class: "itsyncs-skeleton-row" })),
    ),
  );
}

/** The history could not be read: why, in the place of the list, and the way to ask again. */
export function historyFailedView(path: string, why: string): VElement {
  return h(
    "section",
    { class: "itsyncs-history", "aria-labelledby": "history-title" },
    h(
      "div",
      { class: "itsyncs-history-head" },
      h("h2", { id: "history-title", class: "itsyncs-history-title" }, fileView(path)),
    ),
    emptyView({
      text: why,
      button: button(HISTORY.tryAgain, { kind: "open-history", target: path }),
    }),
  );
}

/** The history of a note inside Obsidian: what the plugin says beside the list. */
export const HISTORY = {
  loading: "Loading the history…",
  tryAgain: "Try again",
  noNote: "History is shown for the note that is open. Open a note first.",
  notSynced: (path: string): string =>
    `"${path}" is not synced yet, so the server has no history of it. Try again after it has synced.`,
  offline:
    "The server can't be reached. The history is kept on the server. Try again when this device is online.",
  notSupported:
    "This server is older than the plugin and can't show a file's history here. Its owner can update the server, or open the history on the admin page.",
  refused: "The server did not send the history now. Try again later, or open the admin page.",
  notText:
    "Not possible here: the plugin can restore only a note's text. The owner can restore other files on the admin page.",
  notHere:
    "Not possible here: the file is not on this device. The owner can restore it on the admin page.",
  waits:
    "Not possible now: this note has changes that are not on the server yet. Try again after it has synced.",
  restored: (path: string, when: string): string =>
    `"${path}" has the version of ${when} again. It is sent as a new version, and nothing was removed from the history.`,
  changed: (path: string): string =>
    `"${path}" changed while you were looking, so nothing was restored. Your text is kept.`,
  versionTitle: (path: string, when: string): string => `"${path}", ${when}`,
  compareTitle: (path: string, when: string): string => `"${path}": now and ${when}`,
  compareLine: "Lines with + are only in the older version. Lines with − are only in the note now.",
  same: "This version is the same as the note now.",
  notShown: {
    binary: "This version is not text, so it can't be shown here.",
    "too-large": "This version is too large to show here.",
    "not-kept": "The server no longer keeps the content of this version. Choose another version.",
  },
} as const;
