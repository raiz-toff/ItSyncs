/**
 * The History page: find a file on one side, its versions on the other.
 *
 * Answers (constitution X): Is my data safe? Can I undo this?
 *
 * The list of files is the host's: the core keeps the files of a vault, and the page asks for those
 * that match. Nothing is said about a file the host did not list.
 */
import {
  type Clock,
  type EmptyVm,
  emptyView,
  fileView,
  type HistoryFacts,
  type HistoryVm,
  h,
  historyModel,
  historyView,
  icon,
  listView,
  relative,
  skeletonView,
  type TimeText,
  timeView,
  type VElement,
  withAction,
} from "@obsidockd/ui";

export interface HistoryFileFacts {
  readonly id: string;
  readonly path: string;
  readonly deleted: boolean;
  readonly changedAt: number | null;
}

export interface HistoryPageFacts {
  readonly clock: Clock;
  /** What the person typed. */
  readonly find: string;
  /** The files that match. Null while they are on their way. */
  readonly files: readonly HistoryFileFacts[] | null;
  readonly chosen: string | null;
  /** The chosen file's history. Null while it is on its way, or when no file is chosen. */
  readonly history: HistoryFacts | null;
}

export interface HistoryFileVm {
  readonly id: string;
  readonly path: string;
  readonly deleted: boolean;
  readonly time: TimeText | null;
  readonly chosen: boolean;
}

export interface HistoryPageVm {
  readonly find: string;
  readonly files: readonly HistoryFileVm[] | null;
  readonly empty: EmptyVm | null;
  readonly chosen: boolean;
  readonly history: HistoryVm | null;
}

export function historyPageModel(facts: HistoryPageFacts): HistoryPageVm {
  return {
    find: facts.find,
    files:
      facts.files?.map((f) => ({
        id: f.id,
        path: f.path,
        deleted: f.deleted,
        time: f.changedAt === null ? null : relative(f.changedAt, facts.clock),
        chosen: f.id === facts.chosen,
      })) ?? null,
    empty:
      facts.files?.length === 0
        ? {
            text:
              facts.find === ""
                ? "There are no files yet."
                : `No file matches "${facts.find}". Try a part of its name.`,
            button: null,
          }
        : null,
    chosen: facts.chosen !== null,
    history: facts.history === null ? null : historyModel(facts.history),
  };
}

function fileRow(vm: HistoryFileVm): VElement {
  return h(
    "li",
    { class: "itsyncs-item" },
    withAction(
      h(
        "button",
        {
          type: "button",
          class: "itsyncs-item-line itsyncs-pick",
          "aria-current": vm.chosen ? "true" : null,
        },
        icon(vm.deleted ? "trash-2" : "file"),
        fileView(vm.path),
        vm.deleted ? h("span", { class: "itsyncs-help" }, "Deleted") : null,
        vm.time === null ? null : timeView(vm.time),
      ),
      { kind: "choose-file", target: vm.id },
    ),
  );
}

const NO_FILE: HistoryVm = {
  title: "History",
  file: null,
  deleted: false,
  size: null,
  note: null,
  days: [],
  empty: { text: "Choose a file to see its versions.", button: null },
  more: null,
};

export function historyPageView(vm: HistoryPageVm): VElement {
  const { files } = vm;
  return h(
    "section",
    { class: "itsyncs-block", "aria-labelledby": "history-page-title" },
    h("h1", { id: "history-page-title", class: "itsyncs-page-title" }, "History"),
    h(
      "div",
      { class: `itsyncs-two${vm.chosen ? " is-chosen" : ""}` },
      h(
        "div",
        { class: "itsyncs-panel itsyncs-find" },
        h("label", { class: "itsyncs-sr", for: "find-file" }, "Find a file"),
        h(
          "div",
          { class: "itsyncs-search" },
          icon("search"),
          withAction(
            h("input", {
              id: "find-file",
              type: "search",
              class: "itsyncs-input",
              value: vm.find,
              autocomplete: "off",
              spellcheck: "false",
              placeholder: "Find a file",
            }),
            { kind: "find-file" },
          ),
        ),
        files === null
          ? skeletonView("The files are on their way.", 8)
          : vm.empty === null
            ? listView("Files", files.length, (i) => fileRow(files[i] as HistoryFileVm))
            : emptyView(vm.empty),
      ),
      h(
        "div",
        { class: "itsyncs-panel itsyncs-versions-of" },
        vm.history === null && vm.chosen
          ? skeletonView("The versions are on their way.", 6)
          : historyView(vm.history ?? NO_FILE),
      ),
    ),
  );
}
