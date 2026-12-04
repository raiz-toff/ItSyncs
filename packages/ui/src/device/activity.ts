/**
 * The activity record: one line for one thing that happened, newest first, grouped by day. A code
 * this version does not know is still shown, with the code.
 *
 * Answers (constitution X): Is my data safe? Can I undo this?
 */
import { type Clock, count, dayText, plural, relative, type TimeText } from "../format.js";
import { type IconName, icon } from "../icons.js";
import {
  actionsView,
  type ButtonVm,
  button,
  buttonView,
  type DetailsVm,
  detailsView,
  type EmptyVm,
  emptyView,
  fileView,
  type NoticeVm,
  rowButtonView,
  rowView,
  type Tone,
  timeView,
} from "../parts.js";
import { h, type VElement } from "../tree.js";
import { listView, WINDOW_FROM } from "../window.js";
import { BUTTON, MORE, PANEL } from "./text.js";

/** The message codes the device core sends today. A test compares them with its source. */
export const CORE_MESSAGE_CODES = [
  "blocked-item",
  "held-item",
  "kept-copy",
  "missing-item",
  "move-stale",
  "moved-out-of-synced-set",
  "operation-id-reused",
  "protocol-error",
  "retry-later",
  "stop-update",
  "stop-pair-again",
  "stop-report",
] as const;

/**
 * Events the design needs and the core does not send. The words are ready. A host must not guess
 * one of them from something else.
 */
export const WANTED_MESSAGE_CODES = [
  "conflict-copy",
  "merged",
  "revived",
  "delete-stale",
  "delete-held",
  "matched-history",
  "sent",
  "received",
  "full-check-started",
  "full-check-finished",
  "restored-by-owner",
  "partial-file-kept",
] as const;

/**
 * What the plugin itself records, with no word of the core: a file it does not send, and a file it
 * kept under another name (`plugin` `withheld` and `recovered`).
 */
export const HOST_MESSAGE_CODES = [
  "file-too-large",
  "file-unreadable",
  "file-name-clash",
  "file-folder-clash",
  "file-recovered",
] as const;

export type ActivityCode =
  | (typeof CORE_MESSAGE_CODES)[number]
  | (typeof WANTED_MESSAGE_CODES)[number]
  | (typeof HOST_MESSAGE_CODES)[number];

/** One event as the host keeps it: the core's code and detail, and when the host received it. */
export interface ActivityEvent {
  readonly id: string;
  readonly atMs: number;
  /** A code of `ActivityCode`, or one this version does not know. */
  readonly code: string;
  readonly path: string | null;
  readonly file: string | null;
  readonly reason: string | null;
  /** The other path, such as the second copy's. Null when it is not known. */
  readonly otherPath: string | null;
  /** More than one when the host grouped the same events. */
  readonly count: number;
}

export interface ActivityRowVm {
  readonly id: string;
  readonly icon: IconName;
  readonly tone: Tone;
  readonly title: string;
  /** The file it is about. Null when it is about several, or none. */
  readonly path: string | null;
  readonly text: string;
  readonly time: TimeText;
  readonly button: ButtonVm | null;
  readonly details: DetailsVm | null;
}

export interface ActivityVm {
  readonly days: readonly { readonly day: string; readonly rows: readonly ActivityRowVm[] }[];
  /** When the newest thing happened. */
  readonly latest: TimeText | null;
  readonly empty: EmptyVm | null;
  readonly more: ButtonVm | null;
}

interface Line {
  readonly icon: IconName;
  readonly tone: Tone;
  readonly title: string;
  readonly text: string;
  readonly button?: ButtonVm;
}

/** The list keeps this many lines (components.md 3). */
export const ACTIVITY_MAX = 200;

export const RETRY_TEXT: Readonly<Record<string, string>> = {
  quota:
    "The vault reached its storage limit on the server. The change stays on this device and is tried again. Tell the server's owner.",
  "copy-path-exhausted":
    "The server found no free name for a conflict copy. The change stays on this device and is tried again. Rename or move files in that folder.",
  "commit-recheck-exhausted":
    "The server was busy with the same file. The change stays on this device and is tried again. Nothing to do.",
  "sequence-exhausted":
    "The server needs maintenance by its owner. The change stays on this device and is tried again. Tell the server's owner.",
};

function named(path: string | null): string {
  return path === null ? "A file" : `"${path}"`;
}

function show(path: string | null): { readonly button?: ButtonVm } {
  return path === null
    ? {}
    : { button: button(BUTTON.showFile, { kind: "open-file", target: path }, "link") };
}

function lineOf(e: ActivityEvent): Line {
  const file = named(e.path);
  const n = e.count;
  const panel = { button: button(BUTTON.openPanel, { kind: "open-panel" }, "link") };
  switch (e.code as ActivityCode) {
    case "blocked-item":
      return {
        icon: "file-warning",
        tone: "attention",
        title: plural(n, "Can't sync yet", "{n} files can't sync yet"),
        text: `${file} can't be synced yet. Nothing was deleted or replaced. Look under Needs attention for what to do.`,
        ...panel,
      };
    case "held-item":
      return e.reason === "not-confirmed"
        ? {
            icon: "archive",
            tone: "attention",
            title: "Old copy not removed",
            text: `${file} was kept, because the server could not be asked. Try again when this device is online.`,
            ...panel,
          }
        : {
            icon: "archive",
            tone: "attention",
            title: plural(n, "Old copy kept", "{n} old copies kept"),
            text: `${file} was deleted or moved on the server earlier. The old copy stays on this device. Choose what to do under Needs attention.`,
            ...panel,
          };
    case "missing-item":
      return {
        icon: "file-question",
        tone: "attention",
        title: "Not downloaded",
        text:
          e.reason === "move-refused"
            ? `${file} can't be downloaded now, because the server did not accept its new name. Nothing was changed. Look under Needs attention and fix the name first.`
            : e.reason === "excluded"
              ? `${file} can't be downloaded now, because the server keeps it in a folder that is skipped on this device. Nothing was changed. Sync that folder here again to get it.`
              : `${file} can't be downloaded to this device now. Nothing was changed, and the server keeps the file. Look under Needs attention for what to do.`,
        ...panel,
      };
    case "kept-copy":
      return {
        icon: "archive",
        tone: "info",
        title: "Kept here, not sent",
        text: `${file} was deleted on the server while this device did not sync it. The copy here is kept and is not sent. To put it back on the server, choose Send to the server, or edit the file.`,
        ...(e.path === null
          ? {}
          : { button: button(BUTTON.sendIt, { kind: "send-kept-copy", target: e.path }, "link") }),
      };
    case "move-stale":
      return {
        icon: "arrow-right-left",
        tone: "info",
        title: "Move not applied",
        text: `${file} was moved or deleted elsewhere first, so your move was not applied. This device follows the server. Look at the file where it is now.`,
        ...show(e.path),
      };
    case "moved-out-of-synced-set":
      return {
        icon: "folder-minus",
        tone: "info",
        title: "No longer synced here",
        text: `${file} is now in a place that is not synced, so this device asks the server to delete its copy. Your file stays on this device. To undo it, move the file back: it then syncs as a new file.`,
        ...show(e.path),
      };
    case "operation-id-reused":
      return {
        icon: "triangle-alert",
        tone: "attention",
        title: "Unexpected answer from the server",
        text: `The change to ${e.path === null ? "a file" : file} is kept, and every file is compared with the server again. Copy the details and report the problem.`,
        button: button(BUTTON.copyDetails, { kind: "copy-details" }, "link"),
      };
    case "protocol-error":
      return {
        icon: "triangle-alert",
        tone: "attention",
        title: "The server's answer was not understood",
        text: `The change to ${e.path === null ? "a file" : file} stays on this device. Copy the details and report the problem.`,
        button: button(BUTTON.copyDetails, { kind: "copy-details" }, "link"),
      };
    case "retry-later":
      return {
        icon: "circle-pause",
        tone: "quiet",
        title: "The server asked to wait",
        text:
          RETRY_TEXT[e.reason ?? ""] ??
          "The server can't accept this change now. It stays on this device and is tried again. If this lasts a day, tell the server's owner.",
      };
    case "stop-update":
      return {
        icon: "circle-arrow-up",
        tone: "stopped",
        title: "Sync stopped: update needed",
        text: "The plugin and the server use versions that do not work together. Your files and unsent changes are kept. Update the plugin.",
        button: button(BUTTON.update, { kind: "update-plugin" }, "link"),
      };
    case "stop-pair-again":
      return {
        icon: "unlink",
        tone: "stopped",
        title: "Sync stopped: connect again",
        text: "The server no longer accepts this device. Your files and unsent changes are kept. Connect it again.",
        button: button(BUTTON.connectAgain, { kind: "connect" }, "link"),
      };
    case "stop-report":
      return {
        icon: "octagon-x",
        tone: "stopped",
        title: "Sync stopped",
        text: "Sync stopped because of an unexpected problem. Your files and unsent changes are kept. Copy the details and report the problem.",
        button: button(BUTTON.copyDetails, { kind: "copy-details" }, "link"),
      };
    case "conflict-copy":
      return {
        icon: "files",
        tone: "info",
        title: "Conflict: both versions kept",
        text:
          e.otherPath === null
            ? `${file} was changed in two places, and the changes could not be combined. Both versions are kept. Compare them when you have time.`
            : `${file} was changed in two places, and the changes could not be combined. Both versions are kept: the conflict copy is "${e.otherPath}". Compare them when you have time.`,
        button: button(
          BUTTON.compare,
          { kind: "compare", ...(e.file === null ? {} : { target: e.file }) },
          "link",
        ),
      };
    case "merged":
      return {
        icon: "git-merge",
        tone: "info",
        title: "Auto-merged",
        text: `Two versions of ${e.path === null ? "a file" : file} were combined. The version from this device is in the file's history. Look at the file to check it.`,
        ...show(e.path),
      };
    case "revived":
      return {
        icon: "undo-2",
        tone: "info",
        title: "File brought back",
        text: `${file} was deleted on another device and changed here. The change was kept, so the file is back. Delete it again if you do not want it.`,
        ...show(e.path),
      };
    case "delete-stale":
      return {
        icon: "undo-2",
        tone: "info",
        title: "Delete not applied",
        text: `${file} was changed elsewhere, so your delete was not applied. The file comes back to this device. Delete it again if you do not want it.`,
        ...show(e.path),
      };
    case "delete-held":
      return {
        icon: "circle-pause",
        tone: "attention",
        title: plural(n, "Delete waiting for approval", "{n} deletes waiting for approval"),
        text: "The server paused the delete and asks its owner first. When it answered, nothing was deleted. Nothing to do here. The owner decides on the admin page.",
        ...panel,
      };
    case "matched-history":
      return {
        icon: "arrow-down",
        tone: "quiet",
        title: "Older version updated",
        text: `This device had an older version of ${e.path === null ? "a file" : file}. It was updated. The server has the older version in its history. Nothing to do.`,
      };
    case "sent":
      return {
        icon: "arrow-up",
        tone: "quiet",
        title: plural(n, "Change sent", "{n} changes sent"),
        text:
          n === 1
            ? `The server confirmed the change to ${e.path === null ? "a file" : file}.`
            : "The server confirmed these changes.",
      };
    case "received":
      return {
        icon: "arrow-down",
        tone: "quiet",
        title: plural(n, "Change received", "{n} changes received"),
        text:
          n === 1 ? `${file} was updated from the server.` : "Files were updated from the server.",
      };
    case "full-check-started":
      return {
        icon: "scan-search",
        tone: "quiet",
        title: "Check of all files started",
        text: "Every file is compared with the server. The check deletes nothing. Nothing to do.",
      };
    case "full-check-finished":
      return {
        icon: "scan-search",
        tone: "quiet",
        title: "Check of all files finished",
        text: "Every file was compared with the server. The check deleted nothing. Nothing to do.",
      };
    case "restored-by-owner":
      return {
        icon: "undo-2",
        tone: "info",
        title: "Restored by the owner",
        text: `${file} was put back to an earlier version on the server. Text here that the server never had is kept as a conflict copy. Look at the file.`,
        ...show(e.path),
      };
    case "partial-file-kept":
      return {
        icon: "files",
        tone: "info",
        title: "Unfinished file kept as a copy",
        text: `Obsidian closed while ${e.path === null ? "a file" : file} was being written. What was there is kept as a conflict copy. Compare the two when you have time.`,
        ...show(e.path),
      };
    case "file-too-large":
      return {
        icon: "file-warning",
        tone: "info",
        title: "Too large to sync",
        text: `${file} is too large to send from this device. It stays here as it is. Nothing to do.`,
        ...show(e.path),
      };
    case "file-unreadable":
      return {
        icon: "file-warning",
        tone: "info",
        title: "File can't be read",
        text: `${file} can't be read on this device, so it is not synced. It stays here as it is. Check that the file opens.`,
        ...show(e.path),
      };
    case "file-name-clash":
      return {
        icon: "file-warning",
        tone: "info",
        title: "Same name as another file",
        text: `${file} has the same name as another file here, apart from capital letters, so it is not synced. Both files stay on this device. Rename one of them.`,
        ...show(e.path),
      };
    case "file-folder-clash":
      return {
        icon: "file-warning",
        tone: "info",
        title: "Same name as another folder",
        text: `${file} is in a folder that has the same name as another folder here, apart from capital letters, so it is not synced. Both folders stay on this device. Rename one of them.`,
        ...show(e.path),
      };
    case "file-recovered":
      return {
        icon: "files",
        tone: "info",
        title: "File kept under another name",
        text: `A file was kept as ${e.path === null ? "a new file" : file}, because another file had taken its place. Nothing was lost. Look at both files.`,
        ...show(e.path),
      };
    default:
      return {
        icon: "triangle-alert",
        tone: "attention",
        title: "Sync needs attention",
        text: "Sync reports something that this version of the plugin does not know. The plugin changes no file because of it. Update the plugin.",
        button: button(BUTTON.copyDetails, { kind: "copy-details" }, "link"),
      };
  }
}

function detailsOf(e: ActivityEvent): DetailsVm {
  const rows: (readonly [string, string])[] = [["Code", e.code]];
  if (e.reason !== null) rows.push(["Reason", e.reason]);
  if (e.file !== null) rows.push(["File", e.file]);
  return { rows, copy: null };
}

export function activityRow(event: ActivityEvent, clock: Clock): ActivityRowVm {
  const line = lineOf(event);
  return {
    id: event.id,
    icon: line.icon,
    tone: line.tone,
    title: line.title,
    path: event.count === 1 ? event.path : null,
    text: line.text,
    time: relative(event.atMs, clock),
    button: line.button ?? null,
    details: line.tone === "quiet" ? null : detailsOf(event),
  };
}

/** Ordinary changes that come after each other are one line with a number. */
const GROUPED: readonly string[] = ["sent", "received"];
const GROUP_WITHIN = 60 * 60_000;

/** Newest first, with ordinary changes grouped. */
export function groupEvents(events: readonly ActivityEvent[], clock: Clock): ActivityEvent[] {
  const out: ActivityEvent[] = [];
  let oldest = 0;
  for (const event of [...events].sort((a, b) => b.atMs - a.atMs)) {
    const last = out.at(-1);
    if (
      last !== undefined &&
      last.code === event.code &&
      GROUPED.includes(event.code) &&
      oldest - event.atMs <= GROUP_WITHIN &&
      dayText(last.atMs, clock) === dayText(event.atMs, clock)
    ) {
      out[out.length - 1] = { ...last, count: last.count + event.count };
    } else out.push(event);
    oldest = event.atMs;
  }
  return out;
}

export function activityModel(
  events: readonly ActivityEvent[],
  clock: Clock,
  limit = ACTIVITY_MAX,
): ActivityVm {
  const sorted = groupEvents(events, clock);
  const days: { day: string; rows: ActivityRowVm[] }[] = [];
  const newest = sorted[0];
  for (const event of sorted.slice(0, limit)) {
    const day = dayText(event.atMs, clock);
    const last = days.at(-1);
    const row = activityRow(event, clock);
    if (last?.day === day) last.rows.push(row);
    else days.push({ day, rows: [row] });
  }
  return {
    days,
    empty: sorted.length === 0 ? { text: PANEL.emptyActivity, button: null } : null,
    latest: newest === undefined ? null : relative(newest.atMs, clock),
    more: sorted.length > limit ? button("Show more", { kind: "load-more" }) : null,
  };
}

const SECONDS_FOR_INFORMATION = 8;

/**
 * The notice for an event, or null: ordinary syncing shows none. One that needs the user stays until
 * the user closes it.
 */
export function noticeModel(event: ActivityEvent): NoticeVm | null {
  const line = lineOf(event);
  if (line.tone === "quiet" || line.tone === "good" || line.tone === "busy") return null;
  return {
    tone: line.tone,
    icon: line.icon,
    title: line.title,
    text: line.text,
    button: line.button ?? null,
    secondsShown: line.tone === "info" ? SECONDS_FOR_INFORMATION : null,
  };
}

/** A short confirmation after an action the user chose. */
export function doneNotice(text: string): NoticeVm {
  return { tone: "good", icon: "circle-check", title: null, text, button: null, secondsShown: 4 };
}

/** What a person may want to look at. It does not stop "Synced", and stays until put away. */
const WORTH_A_LOOK: readonly string[] = [
  "conflict-copy",
  "kept-copy",
  "merged",
  "revived",
  "delete-stale",
  "move-stale",
  "moved-out-of-synced-set",
  "restored-by-owner",
  "partial-file-kept",
];

export interface InformationVm {
  readonly title: string;
  /** Files with two versions: all of them in one place, before anything else. */
  readonly conflicts: readonly ActivityRowVm[];
  readonly rows: readonly ActivityRowVm[];
  readonly dismissAll: ButtonVm | null;
}

/** Null when there is nothing new to look at. */
export function informationModel(
  events: readonly ActivityEvent[],
  dismissed: readonly string[],
  clock: Clock,
): InformationVm | null {
  const shown = [...events]
    .filter((e) => WORTH_A_LOOK.includes(e.code) && !dismissed.includes(e.id))
    .sort((a, b) => b.atMs - a.atMs);
  if (shown.length === 0) return null;
  const rows = (conflict: boolean): ActivityRowVm[] =>
    shown
      .filter((e) => (e.code === "conflict-copy") === conflict)
      .map((e) => activityRow(e, clock));
  return {
    title: PANEL.information,
    conflicts: rows(true),
    rows: rows(false),
    dismissAll: shown.length > 1 ? button(BUTTON.dismissAll, { kind: "dismiss" }, "link") : null,
  };
}

function eventRow(
  vm: ActivityRowVm,
  act: VElement | null,
  dismiss: VElement | null,
  long = false,
  /** The list's heading already says what happened, so the line is the file. */
  fileFirst = false,
): VElement {
  return rowView({
    key: vm.id,
    icons: [icon(vm.icon, `itsyncs-tone-${vm.tone}`)],
    title: fileFirst && vm.path !== null ? fileView(vm.path) : vm.title,
    sub: fileFirst || vm.path === null ? null : fileView(vm.path),
    end: timeView(vm.time),
    act,
    more: long
      ? null
      : [
          h("p", { class: "itsyncs-text" }, vm.text),
          vm.button === null || act !== null ? null : actionsView([vm.button]),
          dismiss,
          detailsView(vm.details, MORE.support),
        ],
  });
}

function informationList(
  id: string,
  title: string,
  rows: readonly ActivityRowVm[],
  dismissAll: ButtonVm | null,
): VElement | null {
  if (rows.length === 0) return null;
  const long = rows.length > WINDOW_FROM;
  return h(
    "section",
    { class: "itsyncs-group", "aria-labelledby": id },
    h(
      "div",
      { class: "itsyncs-group-head" },
      h(
        "h3",
        { id, class: "itsyncs-group-title" },
        title,
        rows.length === 1 ? null : h("span", { class: "itsyncs-number" }, count(rows.length)),
      ),
      dismissAll === null ? null : actionsView([dismissAll]),
    ),
    listView(title, rows.length, (i) => {
      const row = rows[i] as ActivityRowVm;
      const act =
        row.button === null
          ? null
          : { ...row.button, short: SHORT[row.button.label] ?? row.button.label };
      return eventRow(
        row,
        act === null ? null : rowButtonView(act, row.path ?? row.title),
        buttonView(button(BUTTON.dismiss, { kind: "dismiss", target: row.id }, "link")),
        long,
        id === "conflicts-title",
      );
    }),
  );
}

const SHORT: Readonly<Record<string, string>> = { [BUTTON.showFile]: BUTTON.showShort };

/** All files with two versions first, then what else is worth a look. */
export function informationView(vm: InformationVm): readonly (VElement | null)[] {
  const only = vm.rows.length === 0 ? vm.dismissAll : null;
  return [
    informationList("conflicts-title", MORE.conflicts, vm.conflicts, only),
    informationList("information-title", vm.title, vm.rows, vm.dismissAll),
  ];
}

/** The record is closed at first: in the ordinary case nobody needs it. */
export function activityView(vm: ActivityVm, id = "activity"): VElement {
  const titleId = `${id}-title`;
  return h(
    "section",
    { class: "itsyncs-group", "aria-labelledby": titleId },
    h(
      "details",
      { class: "itsyncs-closed" },
      h(
        "summary",
        {},
        h("h3", { id: titleId, class: "itsyncs-group-title" }, PANEL.activity),
        vm.latest === null ? null : timeView(vm.latest),
        icon("chevron-right", "itsyncs-chevron"),
      ),
      vm.days.map(({ day, rows }) => [
        h("h4", { class: "itsyncs-day" }, day),
        h(
          "ul",
          { class: "itsyncs-rows" },
          rows.map((row) => eventRow(row, null, null)),
        ),
      ]),
      vm.empty === null ? null : emptyView(vm.empty),
      actionsView(vm.more === null ? [] : [vm.more]),
    ),
  );
}
