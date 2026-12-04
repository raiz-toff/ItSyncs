/**
 * The conflict view: two versions of one file, side by side. The labels are the constitution's
 * (principle VI): "This device", "Server" and "Keep both", with the difference.
 *
 * Answers (constitution X): Is my data safe? Can I undo this?
 *
 * A choice is an ordinary edit and an ordinary delete, so the normal rules protect it. A choice
 * that deletes the second copy is offered only when the host knows that the server has confirmed
 * both versions. Otherwise only "Keep both" works, and the view says why.
 */
import { baseName, bytes, count, plural } from "../format.js";
import { icon } from "../icons.js";
import {
  actionsView,
  type ButtonVm,
  button,
  type ConfirmVm,
  fileView,
  iconButtonView,
  moreView,
  rowButtonView,
  rowView,
  type StateText,
  stateTextView,
} from "../parts.js";
import { h, type VElement } from "../tree.js";
import { CONFLICT, MORE } from "./text.js";

export interface VersionFacts {
  /** Where this version now lives in the vault. */
  readonly path: string;
  readonly sizeBytes: number | null;
  /** Null when it can't be compared as text. */
  readonly text: string | null;
}

export interface ConflictFacts {
  readonly path: string;
  readonly thisDevice: VersionFacts | null;
  readonly server: VersionFacts | null;
  /** True only when the server has confirmed both versions. Null when the host does not know. */
  readonly bothOnServer: boolean | null;
  /** Its place among all files with two versions, from 1. */
  readonly place?: { readonly at: number; readonly of: number };
  /**
   * True when this device made the second copy, so it holds this device's version. False for a copy
   * another device made: then it is called the second copy. Absent: true.
   */
  readonly copyMadeHere?: boolean;
  /** Why the choices that delete a version are off, when the host knows. Absent: not known yet. */
  readonly whyNot?: string | null;
  /** Why only putting the second copy's version into the file is off, such as a picture. */
  readonly copyOff?: string | null;
}

export type LineKind = "same" | "this-device" | "server";

export interface DiffLine {
  readonly kind: LineKind;
  readonly text: string;
}

/** One line of the two columns. Null where a version has no line here. */
export interface PairedLine {
  readonly same: boolean;
  readonly left: string | null;
  readonly right: string | null;
}

/** Lines that only one version has stand side by side, as far as they go. */
export function pairLines(lines: readonly DiffLine[]): PairedLine[] {
  const out: PairedLine[] = [];
  let left: string[] = [];
  let right: string[] = [];
  const flush = (): void => {
    for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
      out.push({ same: false, left: left[i] ?? null, right: right[i] ?? null });
    }
    left = [];
    right = [];
  };
  for (const line of lines) {
    if (line.kind === "this-device") left.push(line.text);
    else if (line.kind === "server") right.push(line.text);
    else {
      flush();
      out.push({ same: true, left: line.text, right: line.text });
    }
  }
  flush();
  return out;
}

/** Lines in a row, or a run of lines that are the same in both and stay folded. */
export interface DiffPart {
  readonly folded: boolean;
  readonly lines: readonly DiffLine[];
}

/** Same lines shown before and after a difference. */
export const CONTEXT_LINES = 3;

export function foldLines(lines: readonly DiffLine[]): DiffPart[] {
  const near = lines.map((_, i) =>
    lines
      .slice(Math.max(0, i - CONTEXT_LINES), i + CONTEXT_LINES + 1)
      .some((line) => line.kind !== "same"),
  );
  const out: { folded: boolean; lines: DiffLine[] }[] = [];
  for (const [i, line] of lines.entries()) {
    const folded = near[i] === false;
    const last = out.at(-1);
    if (last?.folded === folded) last.lines.push(line);
    else out.push({ folded, lines: [line] });
  }
  return out;
}

export type ConflictState = "text" | "not-comparable" | "too-large" | "identical" | "one-gone";

export interface ConflictVm extends StateText {
  readonly state: ConflictState;
  readonly title: string;
  /** The one short reason under the title. */
  readonly line: string;
  /** Which of several it is. Null when it is the only one. */
  readonly place: string | null;
  readonly columns: readonly {
    readonly id: string;
    readonly label: string;
    readonly path: string;
    readonly size: string | null;
  }[];
  readonly lines: readonly DiffLine[];
  /** The lines as they are shown: long runs that are the same in both are folded. */
  readonly parts: readonly DiffPart[];
  readonly differences: number;
  readonly buttons: readonly ButtonVm[];
}

/** Above this the two are not compared here (components.md 5). */
export const COMPARE_MAX_LINES = 2000;

/** The lines both versions share, and the lines only one has, in reading order. */
export function diffLines(thisDevice: string, server: string): DiffLine[] {
  const a = thisDevice.split("\n");
  const b = server.split("\n");
  // Longest common subsequence, from the end, over a table of lengths.
  const width = b.length + 1;
  const table = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i] === b[j]
          ? (table[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const left = a[i];
    const right = b[j];
    if (left !== undefined && left === right) {
      out.push({ kind: "same", text: left });
      i += 1;
      j += 1;
    } else if (
      left !== undefined &&
      (right === undefined || (table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0))
    ) {
      out.push({ kind: "this-device", text: left });
      i += 1;
    } else {
      out.push({ kind: "server", text: right ?? "" });
      j += 1;
    }
  }
  return out;
}

function stateOf(facts: ConflictFacts): ConflictState {
  const { thisDevice, server } = facts;
  if (thisDevice === null || server === null) return "one-gone";
  if (thisDevice.text === null || server.text === null) return "not-comparable";
  if (thisDevice.text === server.text) return "identical";
  const lines = Math.max(thisDevice.text.split("\n").length, server.text.split("\n").length);
  return lines > COMPARE_MAX_LINES ? "too-large" : "text";
}

const NOT_YET =
  "Not possible now: this device does not know yet whether the server has both versions.";

const LINE: Readonly<Record<ConflictState, string>> = {
  text: "Both are kept. Nothing changes until you choose.",
  "not-comparable": "Both are kept. Open each one to look.",
  "too-large": "Both are kept. They are too large to compare here.",
  identical: "The two are now the same. Both are kept.",
  "one-gone": "One of the two is no longer in this vault.",
};

const TEXT: Readonly<Record<ConflictState, (path: string) => StateText>> = {
  text: (path) => ({
    what: `"${path}" was changed in two places, and the changes could not be combined.`,
    safe: "Both versions are kept. Nothing is replaced or deleted until you choose.",
    todo: "Keep both, or keep one of them. The version you do not keep is deleted like any other file, and the server keeps deleted files for as long as its owner has set.",
  }),
  "not-comparable": (path) => ({
    what: `"${path}" has two versions that can't be compared line by line.`,
    safe: "Both versions are kept. Nothing is replaced or deleted until you choose.",
    todo: "Open each one to look. Then keep both, or keep one of them.",
  }),
  "too-large": (path) => ({
    what: `"${path}" has two versions that are too large to compare here.`,
    safe: "Both versions are kept. Nothing is replaced or deleted until you choose.",
    todo: "Open both in the editor. Then keep both, or keep one of them.",
  }),
  identical: (path) => ({
    what: `The two versions of "${path}" are now the same.`,
    safe: "Both files are kept. Nothing is deleted until you choose.",
    todo: "Keep both, or delete one of them in Obsidian.",
  }),
  "one-gone": (path) => ({
    what: `One of the two versions of "${path}" is no longer in this vault.`,
    safe: "This view changed nothing.",
    todo: "Nothing to do here. If you need the other version, look in the file's history.",
  }),
};

export function conflictModel(facts: ConflictFacts): ConflictVm {
  const state = stateOf(facts);
  const { thisDevice, server } = facts;
  const here = facts.copyMadeHere !== false;
  const off = facts.bothOnServer === true ? null : (facts.whyNot ?? NOT_YET);
  const keep = button("Keep both", { kind: "keep-both", target: facts.path }, "main");
  const open = button("Open both in the editor", { kind: "open-both", target: facts.path }, "link");
  const choose = [
    button(
      here ? CONFLICT.keepThisDevice : CONFLICT.keepCopy,
      { kind: "use-this-device", target: facts.path },
      "plain",
      off ?? facts.copyOff ?? null,
    ),
    button(CONFLICT.keepServer, { kind: "use-server", target: facts.path }, "plain", off),
  ];
  const lines = state === "text" ? diffLines(thisDevice?.text ?? "", server?.text ?? "") : [];
  const column = (id: string, label: string, v: VersionFacts | null) =>
    v === null
      ? []
      : [{ id, label, path: v.path, size: v.sizeBytes === null ? null : bytes(v.sizeBytes) }];
  return {
    ...TEXT[state](facts.path),
    state,
    title: `Conflict in "${baseName(facts.path)}"`,
    line: LINE[state],
    place:
      facts.place === undefined || facts.place.of < 2
        ? null
        : `Conflict ${count(facts.place.at)} of ${count(facts.place.of)}`,
    columns: [
      ...column("this-device", here ? "This device" : CONFLICT.copyLabel, thisDevice),
      ...column("server", "Server", server),
    ],
    lines,
    parts: foldLines(lines),
    differences: lines.filter((line, i) => line.kind !== "same" && lines[i - 1]?.kind !== line.kind)
      .length,
    buttons:
      state === "one-gone"
        ? [button("Close", { kind: "close" }, "main")]
        : state === "identical"
          ? [keep, open]
          : [keep, ...choose, open],
  };
}

const SIDE = {
  left: {
    mark: "\u2212",
    className: "itsyncs-line-this-device",
    spoken: "Only on this device: ",
    // The left column holds a copy another device made: it is not this device's version.
    spokenCopy: "Only in the conflict copy: ",
  },
  right: {
    mark: "+",
    className: "itsyncs-line-server",
    spoken: "Only on the server: ",
    spokenCopy: "Only on the server: ",
  },
} as const;

function cellView(
  text: string | null,
  side: keyof typeof SIDE,
  same: boolean,
  copy: boolean,
): VElement {
  const { mark, className } = SIDE[side];
  const spoken = copy ? SIDE[side].spokenCopy : SIDE[side].spoken;
  if (text === null) return h("span", { class: "itsyncs-cell itsyncs-cell-none" });
  return h(
    "span",
    {
      class: same ? `itsyncs-cell itsyncs-cell-${side}` : `itsyncs-cell ${className}`,
      // The same line stands in both columns, and is read once.
      "aria-hidden": same && side === "right" ? "true" : null,
    },
    h("span", { class: "itsyncs-line-mark", "aria-hidden": "true" }, same ? " " : mark),
    same ? null : h("span", { class: "itsyncs-sr" }, spoken),
    h("span", { class: "itsyncs-line-text" }, text === "" ? " " : text),
  );
}

function lineView(line: PairedLine, copy: boolean): VElement {
  return h(
    "li",
    { class: line.same ? "itsyncs-line" : "itsyncs-line is-different" },
    cellView(line.left, "left", line.same, copy),
    cellView(line.right, "right", line.same, copy),
  );
}

const VERSION_ICON = { "this-device": "laptop", server: "server" } as const;

function partView(part: DiffPart, copy: boolean): VElement {
  const lineOf = (line: PairedLine): VElement => lineView(line, copy);
  if (!part.folded) return h("ul", { class: "itsyncs-lines" }, pairLines(part.lines).map(lineOf));
  return h(
    "details",
    { class: "itsyncs-fold" },
    h("summary", {}, plural(part.lines.length, "{n} line is the same", "{n} lines are the same")),
    h("ul", { class: "itsyncs-lines" }, pairLines(part.lines).map(lineOf)),
  );
}

/** What differs comes first, and the choice stays in view under it. */
export function conflictView(
  vm: ConflictVm,
  /** In a dialog of Obsidian the title stands in the dialog's own title. */
  place: "alone" | "in-dialog" = "alone",
): VElement {
  const links = vm.buttons.filter((b) => b.style === "link");
  const copy = vm.columns.some((c) => c.id === "this-device" && c.label === CONFLICT.copyLabel);
  return h(
    "section",
    { class: "itsyncs-conflict", "aria-labelledby": "conflict-title", "data-state": vm.state },
    h(
      "div",
      {},
      h(
        "h2",
        {
          id: "conflict-title",
          class: place === "in-dialog" ? "itsyncs-sr" : "itsyncs-dialog-title",
        },
        vm.title,
      ),
      h("p", { class: "itsyncs-reason" }, vm.line),
      vm.place === null
        ? null
        : h(
            "div",
            { class: "itsyncs-place" },
            h("span", { class: "itsyncs-help" }, vm.place),
            iconButtonView(button("Previous conflict", { kind: "previous-conflict" }), "arrow-up"),
            iconButtonView(button("Next conflict", { kind: "next-conflict" }), "arrow-down"),
          ),
    ),
    vm.columns.length === 0
      ? null
      : h(
          "ul",
          { class: "itsyncs-versions" },
          vm.columns.map((c) =>
            h(
              "li",
              { class: `itsyncs-version itsyncs-version-${c.id}` },
              vm.lines.length === 0
                ? icon(VERSION_ICON[c.id as keyof typeof VERSION_ICON])
                : h(
                    "span",
                    { class: "itsyncs-line-mark", "aria-hidden": "true" },
                    c.id === "server" ? SIDE.right.mark : SIDE.left.mark,
                  ),
              h("h3", { class: "itsyncs-version-label" }, c.label),
              fileView(c.path),
              c.size === null ? null : h("span", { class: "itsyncs-time" }, c.size),
            ),
          ),
        ),
    vm.lines.length === 0
      ? null
      : h(
          "div",
          { class: "itsyncs-diff-box" },
          h(
            "div",
            { class: "itsyncs-diff-head" },
            h(
              "p",
              { class: "itsyncs-help" },
              plural(vm.differences, "{n} difference", "{n} differences"),
            ),
            iconButtonView(
              button("Previous difference", { kind: "previous-difference" }),
              "arrow-up",
            ),
            iconButtonView(button("Next difference", { kind: "next-difference" }), "arrow-down"),
          ),
          h(
            "div",
            {
              class: "itsyncs-diff",
              role: "group",
              tabindex: 0,
              "aria-label": "The two versions, line by line",
            },
            vm.parts.map((part) => partView(part, copy)),
          ),
        ),
    h(
      "div",
      { class: "itsyncs-choice" },
      actionsView(vm.buttons.filter((b) => b.style !== "link")),
    ),
    moreView(MORE.status, stateTextView(vm), actionsView(links)),
  );
}

/** One file with a second copy, as the list of them shows it. */
export interface ConflictPairFacts {
  readonly path: string;
  readonly copyPath: string;
  readonly copyMadeHere: boolean;
}

export interface ConflictListFacts {
  readonly pairs: readonly ConflictPairFacts[];
  /** False when the server could not be asked, so the list has only what this device knows. */
  readonly fromServer: boolean;
  /** True while the server is asked and nothing is known yet. Absent: false. */
  readonly loading?: boolean;
}

/** Every file with a second copy, in one place, each with the way to compare the two. */
export function conflictListView(facts: ConflictListFacts): VElement {
  const line = facts.fromServer ? CONFLICT.listLine : CONFLICT.listLocal;
  if (facts.loading === true && facts.pairs.length === 0) {
    return h(
      "section",
      { class: "itsyncs-conflicts", "aria-labelledby": "conflict-list-title" },
      h("h2", { id: "conflict-list-title", class: "itsyncs-sr" }, CONFLICT.listTitle),
      h("p", { class: "itsyncs-reason", role: "status" }, CONFLICT.loading),
    );
  }
  return h(
    "section",
    { class: "itsyncs-conflicts", "aria-labelledby": "conflict-list-title" },
    h("h2", { id: "conflict-list-title", class: "itsyncs-sr" }, CONFLICT.listTitle),
    h("p", { class: "itsyncs-reason" }, facts.pairs.length === 0 ? CONFLICT.none : line),
    facts.pairs.length === 0
      ? null
      : h(
          "ul",
          { class: "itsyncs-rows" },
          facts.pairs.map((pair) =>
            rowView({
              key: pair.copyPath,
              icons: [icon("files")],
              title: fileView(pair.path),
              sub: [
                h("span", {}, CONFLICT.copyAt),
                fileView(pair.copyPath),
                pair.copyMadeHere ? h("span", {}, CONFLICT.madeHere) : null,
              ],
              end: null,
              act: rowButtonView(
                button(CONFLICT.compare, { kind: "compare", target: pair.copyPath }),
                pair.path,
              ),
              more: null,
            }),
          ),
        ),
  );
}

/**
 * The question before a choice that deletes the second copy. Keeping both has the first focus, and
 * the answer names what is deleted and where its version stays.
 */
export function keepVersionModel(
  which: "copy" | "server",
  path: string,
  copyPath: string,
  /** True when this device made the second copy, so it holds this device's version. */
  here = true,
): ConfirmVm {
  return {
    id: "keep-version",
    title:
      which === "server"
        ? CONFLICT.askServerTitle(path)
        : here
          ? CONFLICT.askThisTitle(path)
          : CONFLICT.askCopyTitle(path),
    body: which === "copy" ? CONFLICT.askThis(copyPath) : CONFLICT.askServer(copyPath),
    safe: button(CONFLICT.keepBothButton, { kind: "close" }, "main"),
    act: button(
      CONFLICT.deleteCopy,
      { kind: which === "copy" ? "keep-copy-version" : "keep-server-version", target: path },
      "danger",
    ),
  };
}
