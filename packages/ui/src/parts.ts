/**
 * The small parts both surfaces share: badge, button, state text, confirmation, progress, field,
 * time, details and empty state. Each is a pure function of its view model.
 *
 * Class names are the same on both surfaces. Only the stylesheet differs (DESIGN.md, "Only the
 * paint differs"): `styles/device.css` uses Obsidian's variables, the admin has its own.
 */
import type { TimeText } from "./format.js";
import { type IconName, icon } from "./icons.js";
import { type Action, type Child, h, type VElement, withAction } from "./tree.js";

/**
 * `good`, `busy` and `quiet` are calm. `attention` means a person is needed, `stopped` means sync
 * has stopped or something is removed, `info` is for reading.
 */
export type Tone = "good" | "busy" | "quiet" | "attention" | "stopped" | "info";

/** The three parts every state says, in this order. None is ever empty. */
export interface StateText {
  /** What happened. */
  readonly what: string;
  /** What it means for the person's notes: what is kept, and where. */
  readonly safe: string;
  /** What to do, or that there is nothing to do. */
  readonly todo: string;
}

export interface ButtonVm {
  readonly label: string;
  readonly action: Action;
  /** `main` is the one action we suggest. `danger` removes something. */
  readonly style: "main" | "plain" | "danger" | "link";
  /** Why the button does nothing now. Null when it works. */
  readonly off: string | null;
  /** A shorter label, for a button that stands in the row of the thing it is about. */
  readonly short?: string;
}

export function button(
  label: string,
  action: Action,
  style: ButtonVm["style"] = "plain",
  off: string | null = null,
): ButtonVm {
  return { label, action, style, off };
}

const BUTTON_CLASS: Readonly<Record<ButtonVm["style"], string>> = {
  main: "itsyncs-btn mod-cta",
  plain: "itsyncs-btn",
  danger: "itsyncs-btn itsyncs-btn-danger",
  link: "itsyncs-link",
};

/** A button that is off stays in the tab order and reads its reason (DESIGN.md 13). */
export function buttonView(vm: ButtonVm, extra: { readonly autofocus?: boolean } = {}): VElement {
  return withAction(
    h(
      "button",
      {
        type: "button",
        class: BUTTON_CLASS[vm.style],
        autofocus: extra.autofocus === true,
        "aria-disabled": vm.off === null ? null : "true",
      },
      vm.label,
      vm.off === null ? null : h("span", { class: "itsyncs-sr" }, ` ${vm.off}`),
    ),
    vm.action,
  );
}

/** A button that is only an icon. Its name is read, and shown while the pointer rests on it. */
export function iconButtonView(vm: ButtonVm, name: IconName, className = ""): VElement {
  return withAction(
    h(
      "button",
      {
        type: "button",
        class: `itsyncs-icon-btn clickable-icon ${className}`.trim(),
        title: vm.label,
        "aria-disabled": vm.off === null ? null : "true",
      },
      icon(name),
      h("span", { class: "itsyncs-sr" }, vm.off === null ? vm.label : `${vm.label} ${vm.off}`),
    ),
    vm.action,
  );
}

/** The one button of a row: its short label, and for a screen reader the thing it is about. */
export function rowButtonView(
  vm: ButtonVm,
  about: string,
  style: "main" | "plain" = "plain",
): VElement {
  return withAction(
    h(
      "button",
      {
        type: "button",
        class: `${BUTTON_CLASS[style]} itsyncs-btn-row`,
        "aria-disabled": vm.off === null ? null : "true",
      },
      vm.short ?? vm.label,
      h("span", { class: "itsyncs-sr" }, vm.off === null ? ` ${about}` : ` ${about} ${vm.off}`),
    ),
    vm.action,
  );
}

export interface RowView {
  readonly key: string;
  readonly icons: readonly VElement[];
  readonly title: Child;
  readonly sub: Child;
  /** At the end of the line: a time, a size. */
  readonly end: Child;
  /** The one action of the row. */
  readonly act: Child;
  /** What opens under the row. Null when there is no more to say. */
  readonly more: Child;
  readonly current?: boolean;
}

/**
 * One line for one thing: what it is, one short reason, one action. Everything else opens under it.
 */
export function rowView(vm: RowView): VElement {
  const line = [
    vm.icons.length === 0 ? null : h("span", { class: "itsyncs-item-icons" }, vm.icons),
    h(
      "span",
      { class: "itsyncs-item-words" },
      h("span", { class: "itsyncs-item-title" }, vm.title),
      vm.sub === null ? null : h("span", { class: "itsyncs-item-sub" }, vm.sub),
    ),
    vm.end === null ? null : h("span", { class: "itsyncs-item-end" }, vm.end),
  ];
  return h(
    "li",
    { class: "itsyncs-item", "data-key": vm.key },
    vm.more === null
      ? h("div", { class: "itsyncs-item-line" }, line)
      : h(
          "details",
          { class: "itsyncs-item-more" },
          h(
            "summary",
            { class: "itsyncs-item-line" },
            line,
            icon("chevron-right", "itsyncs-chevron"),
          ),
          h("div", { class: "itsyncs-item-body" }, vm.more),
        ),
    vm.act === null ? null : h("div", { class: "itsyncs-item-act" }, vm.act),
  );
}

/** One step away: closed until the person opens it. */
export function moreView(label: string, ...children: readonly Child[]): VElement {
  return h(
    "details",
    { class: "itsyncs-more" },
    h("summary", {}, label, icon("chevron-right", "itsyncs-chevron")),
    h("div", { class: "itsyncs-more-body" }, children),
  );
}

/** The shape of a list that is on its way. It has the rows' height, so nothing jumps. */
export function skeletonView(label: string, rows: number): VElement {
  return h(
    "div",
    { class: "itsyncs-skeleton", role: "status" },
    h("span", { class: "itsyncs-sr" }, label),
    Array.from({ length: rows }, () =>
      h("div", { class: "itsyncs-skeleton-row", "aria-hidden": "true" }),
    ),
  );
}

/** Buttons in a row, and under them why one of them is off. */
export function actionsView(buttons: readonly ButtonVm[], className = ""): Child {
  if (buttons.length === 0) return null;
  const reasons = [...new Set(buttons.map((b) => b.off).filter((r) => r !== null))];
  const row = (list: readonly ButtonVm[]): Child =>
    list.length === 0
      ? null
      : h(
          "div",
          { class: `itsyncs-actions ${className}`.trim() },
          list.map((b) => buttonView(b)),
        );
  return [
    row(buttons.filter((b) => b.style !== "danger")),
    // What removes something has a row of its own: one slip must not choose it.
    row(buttons.filter((b) => b.style === "danger")),
    reasons.map((r) => h("p", { class: "itsyncs-help", "aria-hidden": "true" }, r)),
  ];
}

export interface BadgeVm {
  readonly tone: Tone;
  readonly icon: IconName;
  readonly word: string;
}

/** A word in a small shape. The word is never left out, and is read with its meaning. */
export function badgeView(vm: BadgeVm): VElement {
  return h(
    "span",
    { class: `itsyncs-badge itsyncs-tone-${vm.tone}` },
    icon(vm.icon),
    h("span", { class: "itsyncs-sr" }, "Status: "),
    h("span", {}, vm.word),
  );
}

/** What happened, what is kept, what to do. */
export function stateTextView(text: StateText): readonly VElement[] {
  return [
    h("p", { class: "itsyncs-text" }, text.what),
    h("p", { class: "itsyncs-text itsyncs-safe" }, text.safe),
    h("p", { class: "itsyncs-text itsyncs-todo" }, text.todo),
  ];
}

export function timeView(time: TimeText, className = "itsyncs-time"): VElement {
  return h(
    "time",
    { class: className, datetime: time.iso, title: time.exact },
    time.shown,
    time.shown === time.exact ? null : h("span", { class: "itsyncs-sr" }, `, ${time.exact}`),
  );
}

export interface ProgressVm {
  /** The words, with the real numbers. */
  readonly words: string;
  /** Null when the total is not known: then no bar is drawn. */
  readonly percent: number | null;
}

export function progressView(vm: ProgressVm): VElement {
  return h(
    "div",
    { class: "itsyncs-progress" },
    h("p", { class: "itsyncs-progress-words" }, vm.words),
    vm.percent === null
      ? null
      : h("progress", { max: 100, value: Math.round(vm.percent), "aria-label": vm.words }),
  );
}

export interface DetailsVm {
  /** Codes and identifiers, for support. Never the message. */
  readonly rows: readonly (readonly [name: string, value: string])[];
  readonly copy: ButtonVm | null;
}

/** Codes for support. They stand only in what the person has opened, so nothing opens below them. */
export function detailsView(vm: DetailsVm | null, caption: string | null = null): Child {
  if (vm === null || vm.rows.length === 0) return null;
  return h(
    "div",
    { class: "itsyncs-details" },
    // Said once, above the codes: these are for a person who helps, not for the reader.
    caption === null ? null : h("p", { class: "itsyncs-details-title" }, caption),
    keyValuesView(vm.rows),
    vm.copy === null ? null : buttonView(vm.copy),
  );
}

export function keyValuesView(rows: readonly (readonly [name: string, value: string])[]): VElement {
  return h(
    "dl",
    { class: "itsyncs-kv" },
    rows.map(([name, value]) => [h("dt", {}, name), h("dd", {}, value)]),
  );
}

export interface FieldVm {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly value: string;
  readonly help: string | null;
  readonly problem: string | null;
  readonly required: boolean;
  /** `code` is drawn in the mono font and is never corrected by a keyboard. */
  readonly kind: "text" | "code" | "url";
}

export function fieldView(vm: FieldVm): VElement {
  const helpId = `${vm.id}-help`;
  const problemId = `${vm.id}-problem`;
  const described = [vm.problem === null ? null : problemId, vm.help === null ? null : helpId]
    .filter((id) => id !== null)
    .join(" ");
  return h(
    "div",
    { class: "itsyncs-field" },
    h("label", { for: vm.id }, vm.label, vm.required ? " (required)" : null),
    h("input", {
      id: vm.id,
      name: vm.name,
      type: vm.kind === "url" ? "url" : "text",
      class: vm.kind === "code" ? "itsyncs-input itsyncs-mono" : "itsyncs-input",
      value: vm.value,
      required: vm.required,
      autocomplete: "off",
      autocapitalize: vm.kind === "text" ? null : "off",
      spellcheck: vm.kind === "text" ? null : "false",
      "aria-invalid": vm.problem === null ? null : "true",
      "aria-describedby": described === "" ? null : described,
    }),
    vm.problem === null ? null : problemView(vm.problem, problemId),
    vm.help === null ? null : h("p", { id: helpId, class: "itsyncs-help" }, vm.help),
  );
}

/** A problem next to the thing it is about. It is read out at once. */
export function problemView(text: string, id: string | null = null): VElement {
  return h(
    "div",
    { class: "itsyncs-problem", role: "alert" },
    icon("triangle-alert", "itsyncs-tone-attention"),
    h("p", { id }, text),
  );
}

export interface ConfirmVm {
  readonly id: string;
  readonly title: string;
  /** What will happen, and what will not. */
  readonly body: readonly string[];
  /** The way out. It has the first focus, and Esc does the same. */
  readonly safe: ButtonVm;
  readonly act: ButtonVm;
}

/**
 * A confirmation. The host shows it with `showModal()`, so the browser keeps the focus inside, Esc
 * closes it without doing anything, and the focus goes back to the control that opened it.
 */
export function confirmView(vm: ConfirmVm): VElement {
  return h(
    "dialog",
    {
      class: "itsyncs-dialog",
      "aria-labelledby": `${vm.id}-title`,
      "aria-describedby": `${vm.id}-body`,
    },
    h("h2", { id: `${vm.id}-title`, class: "itsyncs-dialog-title" }, vm.title),
    h(
      "div",
      { id: `${vm.id}-body`, class: "itsyncs-dialog-body" },
      vm.body.map((line) => h("p", {}, line)),
    ),
    // What removes something never stands next to the way out.
    vm.act.style === "danger" ? h("div", { class: "itsyncs-actions" }, buttonView(vm.act)) : null,
    h(
      "div",
      { class: "itsyncs-actions itsyncs-actions-end" },
      buttonView(vm.safe, { autofocus: true }),
      vm.act.style === "danger" ? null : buttonView(vm.act),
    ),
  );
}

export interface EmptyVm {
  readonly text: string;
  readonly button: ButtonVm | null;
}

export function emptyView(vm: EmptyVm): VElement {
  return h(
    "div",
    { class: "itsyncs-empty" },
    h("p", {}, vm.text),
    vm.button === null ? null : buttonView(vm.button),
  );
}

export interface NoticeVm {
  readonly tone: Tone;
  readonly icon: IconName;
  /** What happened, in a few words. */
  readonly title: string | null;
  /** What it means, or what to do. */
  readonly text: string;
  readonly button: ButtonVm | null;
  /** Null: it stays until the person closes it. */
  readonly secondsShown: number | null;
}

/** A file's path: mono font, and the whole path stays in the tree. */
export function pathView(path: string): VElement {
  return h("bdi", { class: "itsyncs-path" }, path);
}

/** A file on one line: its name, then in which folder it is. The whole path shows on hover. */
export function fileView(path: string): VElement {
  const at = path.lastIndexOf("/");
  return h(
    "span",
    { class: "itsyncs-file", title: path },
    h("bdi", { class: "itsyncs-file-name" }, path.slice(at + 1)),
    at < 0
      ? null
      : h("span", { class: "itsyncs-file-folder" }, "in ", h("bdi", {}, path.slice(0, at))),
  );
}
