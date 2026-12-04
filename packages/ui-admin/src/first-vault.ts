/**
 * A device's first sync, as the owner sees it (specs/008-first-vault, sections 7 and 8): one card
 * while it runs and for a week after, and the list an undo would act on, before it does.
 *
 * Answers (constitution X): Is my data safe? What is happening now? What do I do?
 */
import { type ButtonVm, button, type Clock, count, plural, relativeTime } from "@obsidockd/ui";

/** What the server tells of one first sync (`server-app` `FirstSyncFacts`). */
export interface FirstSyncCardFacts {
  readonly device: string;
  /** The device's name, or null when it has none yet. */
  readonly name: string | null;
  readonly state: "running" | "quiet" | "done";
  readonly added: number;
  readonly copies: number;
  readonly newestAtMs: number | null;
  readonly heardAtMs: number | null;
  readonly partial: boolean;
  /** Whether this server can undo a first sync (spec 008 request E4). No dead button is shown. */
  readonly canUndo: boolean;
  /** What the device said it will send and has sent, when it tells it (spec 008 request E5). */
  readonly progress?: { readonly done: number; readonly total: number } | null;
}

export interface FirstSyncCardVm {
  readonly id: string;
  readonly tone: "busy" | "quiet" | "done";
  /** One line: who and what. */
  readonly title: string;
  /** Numbers and time, in one line. */
  readonly line: string;
  /** The reassurance or the next step. */
  readonly note: string;
  /** 0 to 1, or null when the device does not tell its total. */
  readonly part: number | null;
  readonly buttons: readonly ButtonVm[];
}

export const FIRST_SYNC_WORDS = {
  unnamed: "A new device",
  sending: (name: string) => `${name} is sending its vault`,
  quiet: (name: string) => `${name} has not sent anything lately`,
  joined: (name: string) => `${name} joined`,
  safe: "A first sync only adds files. Nothing on the server is changed or removed by it.",
  quietNote: (ago: string) =>
    `Last heard ${ago}. It may be closed or offline. Its first sync goes on when it is back. Nothing is lost.`,
  doneNote:
    "If this device had the wrong vault, you can undo its first sync. Its own files stay on it.",
  doneListNote: "The list shows every file it added, and which of them someone changed since.",
  seeList: "See the list",
  undo: "Undo this first sync",
  newest: (ago: string) => `newest ${ago}`,
  atLeast: "at least",
} as const;

function nameOf(facts: FirstSyncCardFacts): string {
  return facts.name === null || facts.name.trim() === "" ? FIRST_SYNC_WORDS.unnamed : facts.name;
}

function numbers(facts: FirstSyncCardFacts): string {
  const least = facts.partial ? `${FIRST_SYNC_WORDS.atLeast} ` : "";
  const { progress } = facts;
  const notes =
    facts.state !== "done" && progress !== undefined && progress !== null && progress.total > 0
      ? `${count(progress.done)} of ${plural(progress.total, "{n} file", "{n} files")} sent`
      : facts.state === "done"
        ? `${least}${plural(facts.added, "{n} file added", "{n} files added")}`
        : `${least}${plural(facts.added, "{n} file", "{n} files")} so far`;
  const copies =
    facts.copies === 0
      ? ""
      : ` · ${plural(facts.copies, "{n} kept as two copies", "{n} kept as two copies")}`;
  return `${notes}${copies}`;
}

/** One card for each first sync the server tells: those running first, then the newest. */
export function firstSyncCardsModel(
  rows: readonly FirstSyncCardFacts[],
  clock: Clock,
): readonly FirstSyncCardVm[] {
  const order = { running: 0, quiet: 1, done: 2 } as const;
  return [...rows]
    .sort(
      (a, b) =>
        order[a.state] - order[b.state] ||
        (b.newestAtMs ?? 0) - (a.newestAtMs ?? 0) ||
        a.device.localeCompare(b.device),
    )
    .map((facts) => {
      const name = nameOf(facts);
      const newest =
        facts.newestAtMs === null
          ? ""
          : ` · ${FIRST_SYNC_WORDS.newest(relativeTime(facts.newestAtMs, clock))}`;
      const { progress } = facts;
      const part =
        facts.state === "done" || progress === undefined || progress === null || progress.total <= 0
          ? null
          : Math.min(1, Math.max(0, progress.done / progress.total));
      const list = button(FIRST_SYNC_WORDS.seeList, {
        kind: "first-sync-list",
        target: facts.device,
      });
      switch (facts.state) {
        case "running":
          return {
            id: facts.device,
            tone: "busy",
            title: FIRST_SYNC_WORDS.sending(name),
            line: `${numbers(facts)}${newest}`,
            note: FIRST_SYNC_WORDS.safe,
            part,
            buttons: [],
          };
        case "quiet": {
          const ago =
            facts.heardAtMs === null ? "a while ago" : relativeTime(facts.heardAtMs, clock);
          return {
            id: facts.device,
            tone: "quiet",
            title: FIRST_SYNC_WORDS.quiet(name),
            line: numbers(facts),
            note: FIRST_SYNC_WORDS.quietNote(ago),
            part,
            buttons: [],
          };
        }
        case "done":
          return {
            id: facts.device,
            tone: "done",
            title: FIRST_SYNC_WORDS.joined(name),
            line: `${numbers(facts)}${newest}`,
            note: facts.canUndo ? FIRST_SYNC_WORDS.doneNote : FIRST_SYNC_WORDS.doneListNote,
            part: null,
            buttons: facts.canUndo
              ? [
                  list,
                  button(FIRST_SYNC_WORDS.undo, { kind: "first-sync-undo", target: facts.device }),
                ]
              : [list],
          };
        default:
          return facts.state satisfies never;
      }
    });
}

/** One page of the undo's dry run, as the server tells it (`server-app` `UndoPreview`). */
export interface UndoPageFacts {
  readonly remove: readonly { readonly path: string; readonly kind: "note" | "copy" }[];
  readonly keep: readonly {
    readonly path: string;
    readonly kind: "note" | "copy";
    readonly why: "changed-since";
  }[];
}

export interface UndoRowVm {
  readonly path: string;
  /** What happens to it, in a few words. */
  readonly fate: string;
}

export interface UndoListVm {
  readonly title: string;
  /** The numbers, in plain words. */
  readonly lead: string;
  /** What an undo does not do. */
  readonly safe: readonly string[];
  readonly remove: readonly UndoRowVm[];
  readonly keep: readonly UndoRowVm[];
  /** Whether the list is still being read. */
  readonly reading: boolean;
  /** Null where the server cannot undo yet: then the list is only shown. */
  readonly confirm: ButtonVm | null;
  readonly cancel: ButtonVm;
}

export const UNDO_WORDS = {
  title: (name: string) => `Undo the first sync of ${name}`,
  listTitle: (name: string) => `What ${name} added`,
  lead: (notes: number, copies: number, kept: number) => {
    const going = [
      notes === 0 ? null : plural(notes, "{n} file it added", "{n} files it added"),
      copies === 0
        ? null
        : plural(copies, "{n} conflict copy it made", "{n} conflict copies it made"),
    ].filter((part): part is string => part !== null);
    const first =
      going.length === 0
        ? "Nothing that this device added is still unchanged on the server."
        : `${going.join(" and ")} will go to the recycle bin. You can restore ${notes + copies === 1 ? "it" : "them"} from there.`;
    return kept === 0
      ? first
      : `${first} ${plural(kept, "{n} file stays, because someone changed it since.", "{n} files stay, because someone changed them since.")}`;
  },
  safe: [
    "The device is disconnected first. Its own files stay on it, untouched.",
    "Notes that were on the server before this device joined are not touched.",
    "Other devices move the removed files to their trash.",
  ],
  note: "Goes to the recycle bin",
  copy: "Conflict copy: goes to the recycle bin. The note it was made beside stays.",
  changed: "Stays: changed by someone since",
  reading: "Reading the list…",
  confirm: (n: number) => plural(n, "Undo: remove {n} file", "Undo: remove {n} files"),
  nothing: "Nothing to undo",
  readingOff: "Wait until the whole list is read.",
  cancel: "Keep everything",
  close: "Close",
} as const;

/** The undo's list, from every page read so far. The undo works only on the whole list. */
export function undoListModel(
  name: string | null,
  device: string,
  pages: readonly UndoPageFacts[],
  reading: boolean,
  canUndo: boolean,
): UndoListVm {
  const remove = pages.flatMap((page) => page.remove);
  const keep = pages.flatMap((page) => page.keep);
  const notes = remove.filter((row) => row.kind === "note").length;
  const copies = remove.length - notes;
  const byPath = (a: UndoRowVm, b: UndoRowVm): number => a.path.localeCompare(b.path);
  const off = reading ? UNDO_WORDS.readingOff : remove.length === 0 ? UNDO_WORDS.nothing : null;
  const shown = name === null || name.trim() === "" ? FIRST_SYNC_WORDS.unnamed : name;
  return {
    title: canUndo ? UNDO_WORDS.title(shown) : UNDO_WORDS.listTitle(shown),
    lead: reading ? UNDO_WORDS.reading : UNDO_WORDS.lead(notes, copies, keep.length),
    safe: UNDO_WORDS.safe,
    remove: remove
      .map((row) => ({
        path: row.path,
        fate: row.kind === "copy" ? UNDO_WORDS.copy : UNDO_WORDS.note,
      }))
      .sort(byPath),
    keep: keep.map((row) => ({ path: row.path, fate: UNDO_WORDS.changed })).sort(byPath),
    reading,
    confirm: canUndo
      ? button(
          UNDO_WORDS.confirm(remove.length),
          { kind: "first-sync-undo-confirm", target: device },
          "danger",
          off,
        )
      : null,
    cancel: button(canUndo ? UNDO_WORDS.cancel : UNDO_WORDS.close, {
      kind: "first-sync-undo-cancel",
      target: device,
    }),
  };
}
