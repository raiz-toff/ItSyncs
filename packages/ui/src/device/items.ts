/**
 * The item lists of the side panel, each item with the choices the protocol defines and no other.
 *
 * Answers (constitution X): Is my data safe? What went wrong, and what do I do?
 *
 * No action here deletes anything on the server (FR-134). "Remove this copy" opens a confirmation,
 * and the core removes the copy only after the server confirms that it holds the version (FR-138).
 */
import type { BlockedItem, HeldItem, LocalExclusion, MissingItem } from "@obsidockd/protocol";
import { count } from "../format.js";
import { type IconName, icon } from "../icons.js";
import {
  actionsView,
  type ButtonVm,
  button,
  type ConfirmVm,
  type DetailsVm,
  detailsView,
  emptyView,
  fileView,
  moreView,
  problemView,
  rowButtonView,
  rowView,
  stateTextView,
  type Tone,
} from "../parts.js";
import { type Child, h, type VElement } from "../tree.js";
import { listView, WINDOW_FROM } from "../window.js";
import { type DeviceFacts, type ItemExtra, itemKey, whyNoDownload } from "./facts.js";
import { BUTTON, CHOICE, ITEM, type LabelledText, MORE, PANEL, REMOVE_COPY } from "./text.js";

/** Ten or more of one kind become one card with a list inside (components.md 4). */
export const GROUP_FROM = 10;

export interface ItemVm extends LabelledText {
  readonly key: string;
  readonly icons: readonly IconName[];
  readonly tone: Tone;
  readonly path: string | null;
  /** The other file the trouble is about, when it is known. */
  readonly other: string | null;
  /** The paths of a grouped card. */
  readonly paths: readonly string[];
  readonly buttons: readonly ButtonVm[];
  /** What a choice the user made is doing, or why it did nothing. */
  readonly note: string | null;
  /** True when the note says that something could not be done. */
  readonly noteIsProblem: boolean;
  readonly details: DetailsVm | null;
}

/** Items of one kind: one title, one reason, the actions for all of them, and a line for each. */
export interface SectionVm {
  readonly key: string;
  readonly title: string;
  readonly line: string;
  readonly icons: readonly IconName[];
  readonly tone: Tone;
  readonly count: number;
  readonly items: readonly ItemVm[];
  readonly bulk: readonly ButtonVm[];
}

export interface GroupVm {
  readonly id: string;
  readonly title: string;
  readonly tone: Tone;
  readonly icon: IconName;
  readonly count: number;
  readonly items: readonly ItemVm[];
  /** The same items, by kind. */
  readonly sections: readonly SectionVm[];
  /** One action for every old copy (FR-118). */
  readonly bulk: readonly ButtonVm[];
  readonly empty: string | null;
  /** Closed at first, with its count in the title. */
  readonly closed: boolean;
}

function details(rows: readonly (readonly [string, string | null])[]): DetailsVm {
  return {
    rows: rows.flatMap(([k, v]) => (v === null ? [] : [[k, v] as const])),
    copy: button(BUTTON.copyDetails, { kind: "copy-details" }, "link"),
  };
}

/** Why the server can't be asked now, or null. A removal needs its answer (FR-138). */
function needsServer(facts: DeviceFacts): string | null {
  const status = facts.status;
  if (status === null || status.state === "offline") return CHOICE.needsServer;
  const step = status.detail.nextStep;
  const stopped = [
    "update-app",
    "pair-again",
    "report-problem",
    "ask-owner-to-confirm-device",
    "wait-for-owner",
    "wait-and-retry",
  ];
  return step !== null && stopped.includes(step) ? CHOICE.needsServer : null;
}

const ITEM_BASE = { icons: [], other: null, paths: [], note: null, noteIsProblem: false } as const;

function blockedText(item: BlockedItem, extra: ItemExtra): LabelledText {
  const { path } = item;
  // A reason a newer core may add arrives as text this version does not know.
  switch (item.reason) {
    case "path-collision":
      return ITEM.collision(path, extra.collidesWith ?? null);
    case "path-rejected":
      return extra.rejectedReason === "outside-synced-set"
        ? ITEM.outside(path)
        : ITEM.rejected(path, extra.rejectedReason ?? null);
    case "not-representable":
      return ITEM.notRepresentable(path);
    case "verification-failed":
      return ITEM.damaged(path);
    case "local-obstacle":
      return item.targetPath === null
        ? ITEM.obstacle(path, extra.inTheWay ?? null)
        : ITEM.obstacleAtTarget(path, item.targetPath);
    default:
      item.reason satisfies never;
      return ITEM.unknownBlocked(path);
  }
}

function blockedButtons(item: BlockedItem, extra: ItemExtra): ButtonVm[] {
  const show = (path: string): ButtonVm =>
    button(BUTTON.showFile, { kind: "open-file", target: path });
  const rename = (path: string, style: ButtonVm["style"] = "main"): ButtonVm => ({
    ...button(BUTTON.rename, { kind: "rename-file", target: path }, style),
    short: BUTTON.renameShort,
  });
  switch (item.reason) {
    case "path-collision":
    case "path-rejected":
      return [rename(item.path), show(item.path)];
    case "verification-failed":
      return [button(BUTTON.tryNow, { kind: "sync-now" }, "main")];
    case "local-obstacle": {
      const inTheWay = item.targetPath ?? extra.inTheWay ?? null;
      return inTheWay === null ? [] : [rename(inTheWay), show(inTheWay)];
    }
    case "not-representable":
      return [show(item.path)];
    default:
      return [button(BUTTON.update, { kind: "update-plugin" }, "main")];
  }
}

function blockedVm(item: BlockedItem, facts: DeviceFacts): ItemVm {
  const key = itemKey({ list: "blocked", item });
  const extra = facts.host.extras[key] ?? {};
  return {
    ...ITEM_BASE,
    ...blockedText(item, extra),
    key,
    icons: ["file-warning"],
    tone: "attention",
    path: item.path,
    other: extra.collidesWith ?? extra.inTheWay ?? item.targetPath,
    buttons: blockedButtons(item, extra),
    details: details([
      ["Code", item.reason],
      ["Server's reason", extra.rejectedReason ?? null],
      ["File", item.fileId],
    ]),
  };
}

function noteOf(
  extra: ItemExtra,
  working: string,
): Pick<ItemVm, "note" | "noteIsProblem"> & { readonly off: string | null } {
  switch (extra.choice ?? null) {
    case "working":
      return { note: working, noteIsProblem: false, off: working };
    case "not-confirmed":
      return { note: CHOICE.notConfirmed, noteIsProblem: true, off: null };
    case "after-check":
      return { note: CHOICE.afterCheck, noteIsProblem: false, off: CHOICE.afterCheck };
    default:
      return { note: null, noteIsProblem: false, off: null };
  }
}

function heldVm(item: HeldItem, facts: DeviceFacts): ItemVm {
  const key = itemKey({ list: "held", item });
  const { off, ...note } = noteOf(facts.host.extras[key] ?? {}, CHOICE.working.remove);
  return {
    ...ITEM_BASE,
    ...ITEM.held(item.path),
    ...note,
    key,
    icons: ["archive"],
    tone: "attention",
    path: item.path,
    buttons: [
      button(BUTTON.keep, { kind: "choose-keep-held", target: item.path }, "main"),
      button(
        BUTTON.removeCopy,
        { kind: "ask-remove-copy", target: item.path },
        "danger",
        off === null ? needsServer(facts) : off,
      ),
    ],
    details: details([
      ["Code", "held-local"],
      ["File", item.fileId],
    ]),
  };
}

function bulkHeld(n: number, facts: DeviceFacts): ButtonVm[] {
  return [
    button(BUTTON.keepAll, { kind: "choose-keep-all-held" }, "main"),
    button(BUTTON.removeAll(n), { kind: "ask-remove-all-copies" }, "danger", needsServer(facts)),
  ];
}

function heldItems(facts: DeviceFacts): ItemVm[] {
  const { held } = facts;
  if (held.length < GROUP_FROM) return held.map((item) => heldVm(item, facts));
  return [
    {
      ...ITEM_BASE,
      ...ITEM.heldMany(held.length),
      key: "held-many",
      icons: ["archive"],
      tone: "attention",
      path: null,
      paths: held.map((i) => i.path),
      buttons: bulkHeld(held.length, facts),
      details: details([["Code", "held-local"]]),
    },
  ];
}

function missingVm(item: MissingItem, facts: DeviceFacts): ItemVm {
  const key = itemKey({ list: "missing", item });
  const { off, ...note } = noteOf(facts.host.extras[key] ?? {}, CHOICE.working.download);
  if (item.holdId !== null) {
    // FR-134: "Download again" is not offered while a hold is unresolved.
    return {
      ...ITEM_BASE,
      ...ITEM.deleteHeld(item.path),
      key,
      icons: ["trash-2", "circle-pause"],
      tone: "attention",
      path: item.path,
      buttons: [
        {
          ...button(BUTTON.serverPage, { kind: "open-server-page", target: item.holdId }),
          short: BUTTON.serverPageShort,
        },
      ],
      details: details([
        ["Code", "delete-held"],
        ["File", item.fileId],
        ["Hold", item.holdId],
      ]),
    };
  }
  const why = whyNoDownload(item, facts);
  if (why !== null) {
    // The core offers no download now (FR-134): the words say what comes first.
    return {
      ...ITEM_BASE,
      ...(why === "move-refused" ? ITEM.missingRefused(item.path) : ITEM.missingSkipped(item.path)),
      key,
      icons: ["file-question"],
      tone: "attention",
      path: item.path,
      buttons: [
        button(BUTTON.leave, { kind: "choose-keep-missing", target: item.fileId }),
        ...(why === "excluded" ? [button(BUTTON.folders, { kind: "choose-folders" }, "link")] : []),
      ],
      details: details([
        ["Code", "missing"],
        ["Reason", why],
        ["File", item.fileId],
      ]),
    };
  }
  return {
    ...ITEM_BASE,
    ...ITEM.missing(item.path),
    ...note,
    key,
    icons: ["file-question"],
    tone: "attention",
    path: item.path,
    buttons: [
      {
        ...button(
          BUTTON.downloadAgain,
          { kind: "choose-download-again", target: item.fileId },
          "main",
          off,
        ),
        short: BUTTON.downloadShort,
      },
      button(BUTTON.leave, { kind: "choose-keep-missing", target: item.fileId }),
    ],
    details: details([
      ["Code", "missing"],
      ["File", item.fileId],
    ]),
  };
}

function missingItems(facts: DeviceFacts): ItemVm[] {
  const waiting = facts.missing.filter((m) => m.holdId !== null);
  const gone = facts.missing.filter((m) => m.holdId === null);
  const out = gone.map((item) => missingVm(item, facts));
  if (waiting.length < GROUP_FROM) return [...out, ...waiting.map((i) => missingVm(i, facts))];
  return [
    ...out,
    {
      ...ITEM_BASE,
      ...ITEM.deleteHeldMany(waiting.length),
      key: "delete-held-many",
      icons: ["trash-2", "circle-pause"],
      tone: "attention",
      path: null,
      paths: waiting.map((i) => i.path),
      buttons: [button(BUTTON.serverPage, { kind: "open-server-page" })],
      details: details([["Code", "delete-held"]]),
    },
  ];
}

function exclusionText(item: LocalExclusion, facts: DeviceFacts, extra: ItemExtra): LabelledText {
  switch (item.kind) {
    case "quarantine":
      return ITEM.quarantine(item.path);
    case "placeholder":
      return ITEM.placeholder(item.path, extra.sizeBytes ?? null, facts.host.sizeLimitBytes);
    case "excluded":
      return ITEM.excluded(item.path);
    default:
      return item.kind satisfies never;
  }
}

const EXCLUSION_ICON: Readonly<Record<LocalExclusion["kind"], IconName>> = {
  quarantine: "file-x",
  placeholder: "cloud",
  excluded: "folder-minus",
};

function exclusionVm(item: LocalExclusion, facts: DeviceFacts): ItemVm {
  const key = itemKey({ list: "exclusion", item });
  return {
    ...ITEM_BASE,
    ...exclusionText(item, facts, facts.host.extras[key] ?? {}),
    key,
    icons: [EXCLUSION_ICON[item.kind]],
    tone: "quiet",
    path: item.path,
    buttons:
      item.kind === "excluded" ? [button(BUTTON.folders, { kind: "choose-folders" }, "link")] : [],
    details: null,
  };
}

function bulkOf(items: readonly ItemVm[], facts: DeviceFacts): readonly ButtonVm[] {
  const kinds = new Set(items.flatMap((item) => item.buttons.map((b) => b.action.kind)));
  if (items.length < 2) return [];
  if (kinds.has("choose-keep-held")) return bulkHeld(items.length, facts);
  if (kinds.has("choose-download-again")) {
    const open = items.filter((item) => item.buttons[0]?.off === null).length;
    return [
      button(
        BUTTON.downloadAll(items.length),
        { kind: "choose-download-all" },
        "main",
        open === 0 ? (items[0]?.buttons[0]?.off ?? null) : null,
      ),
    ];
  }
  // One action that is the same for each of them stands once.
  const [first] = items;
  const same = first?.buttons.find(
    (b) => b.action.target === undefined && b.action.kind !== "copy-details",
  );
  if (same !== undefined) return [same];
  return kinds.has("open-server-page")
    ? [button(BUTTON.serverPage, { kind: "open-server-page" })]
    : [];
}

/** Items of one kind stand together, in the order in which each kind first comes. */
export function sectionsOf(items: readonly ItemVm[], facts: DeviceFacts): SectionVm[] {
  const kinds = new Map<string, ItemVm[]>();
  for (const item of items) kinds.set(item.label, [...(kinds.get(item.label) ?? []), item]);
  return [...kinds].flatMap(([title, list]) => {
    const [first] = list;
    if (first === undefined) return [];
    return [
      {
        key: first.key,
        title,
        line: first.line,
        icons: first.icons,
        tone: first.tone,
        count: list.length,
        items: list,
        bulk: bulkOf(list, facts),
      },
    ];
  });
}

/** Items that stop "Synced". */
export function needsYouModel(facts: DeviceFacts): GroupVm {
  const items = [
    ...facts.blocked.map((item) => blockedVm(item, facts)),
    ...heldItems(facts),
    ...missingItems(facts),
  ];
  const held = facts.held.length;
  return {
    id: "needs-you",
    title: PANEL.needsYou,
    tone: items.length === 0 ? "quiet" : "attention",
    icon: items.length === 0 ? "circle-check" : "triangle-alert",
    count: facts.blocked.length + held + facts.missing.length,
    items,
    sections: sectionsOf(items, facts),
    bulk: held > 1 && held < GROUP_FROM ? bulkHeld(held, facts) : [],
    empty: items.length === 0 ? PANEL.emptyNeeds : null,
    closed: false,
  };
}

/** Items that do not stop "Synced", and are never hidden. Null when there are none. */
export function notHereModel(facts: DeviceFacts): GroupVm | null {
  if (facts.exclusions.length === 0) return null;
  const items = facts.exclusions.map((item) => exclusionVm(item, facts));
  return {
    id: "not-here",
    title: PANEL.notHere,
    tone: "quiet",
    icon: "folder-minus",
    count: facts.exclusions.length,
    items,
    sections: sectionsOf(items, facts),
    bulk: [],
    empty: null,
    closed: true,
  };
}

/** The confirmation for "Remove this copy". The safe button has the first focus. */
export function removeCopyModel(path: string): ConfirmVm {
  return {
    id: "remove-copy",
    title: REMOVE_COPY.title(path),
    body: REMOVE_COPY.body,
    safe: button(BUTTON.keep, { kind: "close" }, "main"),
    act: button(BUTTON.removeCopy, { kind: "choose-remove-held", target: path }, "danger"),
  };
}

export function removeAllCopiesModel(n: number): ConfirmVm {
  return {
    id: "remove-all-copies",
    title: REMOVE_COPY.titleAll(n),
    body: REMOVE_COPY.bodyAll,
    safe: button(BUTTON.keepAll, { kind: "close" }, "main"),
    act: button(BUTTON.removeAll(n), { kind: "choose-remove-all-held" }, "danger"),
  };
}

function noteView(vm: ItemVm): Child {
  if (vm.note === null) return null;
  return vm.noteIsProblem
    ? problemView(vm.note)
    : h("p", { class: "itsyncs-note", role: "status" }, vm.note);
}

/** What opens under an item: all it says, its other actions, and the codes under "Details". */
function itemMore(vm: ItemVm, shown: ButtonVm | null): Child {
  return [
    stateTextView(vm),
    actionsView(vm.buttons.filter((b) => b !== shown).map(calm)),
    detailsView(vm.details, MORE.support),
  ];
}

/** The file a name clashes with, or that is in the way. */
function otherView(vm: ItemVm): Child {
  if (vm.other === null) return null;
  const word = vm.details?.rows.some(([, v]) => v === "local-obstacle")
    ? MORE.inTheWay
    : MORE.clash;
  return h("span", { class: "itsyncs-other" }, `${word} `, fileView(vm.other));
}

function rowAct(vm: ItemVm, shown: ButtonVm | null): Child {
  return shown === null ? null : rowButtonView(shown, vm.path ?? vm.label);
}

/**
 * One of several items of a kind. The kind stands above, so the line is the file. In a long list
 * every line has one height, so nothing opens under it.
 */
function itemRow(vm: ItemVm, section: SectionVm, long: boolean): VElement {
  const same = section.bulk.some((b) => b.action.target === undefined && b.style === "main");
  const [first] = vm.buttons;
  const shown = first === undefined || same || first.style === "link" ? null : first;
  return rowView({
    key: vm.key,
    icons: [],
    title: vm.path === null ? vm.label : fileView(vm.path),
    sub:
      vm.note === null && vm.other === null
        ? null
        : [otherView(vm), vm.note === null ? null : h("span", { role: "status" }, vm.note)],
    end: null,
    act: rowAct(vm, shown),
    more: long ? null : itemMore(vm, shown),
  });
}

/** The only item of its kind: the kind, the file and the reason in one place. */
function itemAlone(vm: ItemVm): VElement {
  const shown = vm.buttons.find((b) => b.style === "main") ?? vm.buttons[0] ?? null;
  return h(
    "ul",
    { class: "itsyncs-rows" },
    rowView({
      key: vm.key,
      icons: vm.icons.map((name) => icon(name, `itsyncs-tone-${vm.tone}`)),
      title: vm.label,
      sub: [vm.path === null ? null : fileView(vm.path), otherView(vm), h("span", {}, vm.line)],
      end: null,
      act: vm.paths.length > 0 || shown?.style === "link" ? null : rowAct(vm, shown),
      more: itemMore(vm, shown?.style === "link" ? null : shown),
    }),
    vm.note === null ? null : h("li", { class: "itsyncs-item-note" }, noteView(vm)),
  );
}

/** Several kinds stand in one panel, so no one action of them is filled. */
const calm = (b: ButtonVm): ButtonVm => (b.style === "main" ? { ...b, style: "plain" } : b);

const isDanger = (b: ButtonVm): boolean => b.style === "danger";

const bulkView = (buttons: readonly ButtonVm[]): Child =>
  actionsView(buttons.filter((b) => !isDanger(b)).map(calm));

/** Removing is a step of its own, never beside the button that keeps. */
function removeStep(buttons: readonly ButtonVm[]): Child {
  const danger = buttons.filter(isDanger);
  return danger.length === 0
    ? null
    : moreView(
        MORE.removeInstead,
        h("p", { class: "itsyncs-text" }, REMOVE_COPY.bodyAll[0]),
        actionsView(danger),
      );
}

/** Many of one kind as one item: the files are one step away, and never thousands at once. */
function itemMany(vm: ItemVm): VElement {
  return h(
    "div",
    { class: "itsyncs-section-body" },
    bulkView(vm.buttons),
    moreView(
      MORE.files,
      listView(vm.label, vm.paths.length, (i) =>
        h("li", { class: "itsyncs-path-row" }, fileView(vm.paths[i] as string)),
      ),
    ),
    removeStep(vm.buttons),
    moreView(MORE.status, stateTextView(vm), detailsView(vm.details, MORE.support)),
  );
}

export function sectionView(vm: SectionVm): VElement {
  const [only] = vm.items;
  const many = only !== undefined && only.paths.length > 0;
  const long = vm.items.length > WINDOW_FROM;
  if (vm.items.length === 1 && only !== undefined && !many) {
    return h("div", { class: "itsyncs-section", "data-key": vm.key }, itemAlone(only));
  }
  return h(
    "div",
    { class: "itsyncs-section", "data-key": vm.key },
    h(
      "div",
      { class: "itsyncs-section-head" },
      h(
        "span",
        { class: "itsyncs-item-icons" },
        vm.icons.map((name) => icon(name, `itsyncs-tone-${vm.tone}`)),
      ),
      h(
        "div",
        { class: "itsyncs-item-words" },
        h(
          "h4",
          { class: "itsyncs-item-title" },
          vm.title,
          many ? null : h("span", { class: "itsyncs-number" }, count(vm.count)),
        ),
        h("p", { class: "itsyncs-item-sub" }, vm.line),
      ),
    ),
    many && only !== undefined
      ? itemMany(only)
      : [
          bulkView(vm.bulk),
          listView(vm.title, vm.items.length, (i) => itemRow(vm.items[i] as ItemVm, vm, long)),
          removeStep(vm.bulk),
          long && only !== undefined
            ? moreView(
                MORE.status,
                h("p", { class: "itsyncs-text" }, only.safe),
                h("p", { class: "itsyncs-text itsyncs-todo" }, only.todo),
              )
            : null,
        ],
  );
}

/** In the panel, the status above already says how many need the person. */
export function groupView(vm: GroupVm, place: "alone" | "in-panel" = "alone"): VElement {
  const titleId = `${vm.id}-title`;
  const heading = h(
    "h3",
    {
      id: titleId,
      class: place === "in-panel" ? "itsyncs-sr" : "itsyncs-group-title",
    },
    h("span", {}, vm.title),
    vm.count > 0 ? h("span", { class: "itsyncs-number" }, count(vm.count)) : null,
  );
  const sections = vm.sections.map(sectionView);
  return h(
    "section",
    { class: "itsyncs-group", "aria-labelledby": titleId },
    vm.closed
      ? h(
          "details",
          { class: "itsyncs-closed" },
          h("summary", {}, heading, icon("chevron-right", "itsyncs-chevron")),
          sections,
        )
      : [heading, sections],
    vm.empty === null ? null : emptyView({ text: vm.empty, button: null }),
  );
}
