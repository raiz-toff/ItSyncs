/**
 * What the plugin asks of Obsidian's own controls: dialogs, short messages, menus, choices, setting
 * rows and icons. Plain data and one interface, with nothing of Obsidian in it: a host package
 * implements it with the real API, and the preview with a look-alike.
 *
 * Our own parts stay only for what Obsidian does not have: the sync panel, the conflict view, the
 * record of what happened, held items and progress.
 */
import { type ConflictVm, conflictView } from "./device/conflict.js";
import type { HeldDeletePromptVm } from "./device/held-delete.js";
import type { ItemVm } from "./device/items.js";
import { PAIRING_STEPS, type PairingVm } from "./device/pairing.js";
import type { SettingRowVm, SettingsVm } from "./device/settings.js";
import type { StatusVm } from "./device/status.js";
import { BUTTON, DEVICE, MORE, NATIVE } from "./device/text.js";
import { bytes, cutMiddle } from "./format.js";
import type { IconName } from "./icons.js";
import type {
  ButtonVm,
  ConfirmVm,
  DetailsVm,
  FieldVm,
  NoticeVm,
  ProgressVm,
  StateText,
} from "./parts.js";
import { KEY_NAMES, type Shortcut } from "./shortcuts.js";
import type { Action, VElement } from "./tree.js";

/** The product's own icon, added to Obsidian's under this name. */
export const LOGO_ICON = "itsyncs-logo";
export type NativeIcon = IconName | typeof LOGO_ICON;

/** The parts of a dialog, in order. The host draws the fields and switches with Obsidian's rows. */
export type NativeBlock =
  | { readonly kind: "text"; readonly text: string; readonly muted: boolean }
  | { readonly kind: "problem"; readonly text: string }
  | { readonly kind: "field"; readonly field: FieldVm }
  | {
      readonly kind: "toggle";
      readonly label: string;
      readonly on: boolean;
      readonly action: Action;
    }
  | {
      readonly kind: "facts";
      readonly rows: readonly (readonly [name: string, value: string])[];
    }
  | { readonly kind: "points"; readonly lines: readonly string[] }
  | { readonly kind: "files"; readonly paths: readonly string[]; readonly more: string | null }
  | { readonly kind: "steps"; readonly step: number; readonly of: number }
  | { readonly kind: "progress"; readonly progress: ProgressVm }
  | { readonly kind: "more"; readonly label: string; readonly lines: readonly string[] }
  | { readonly kind: "codes"; readonly details: DetailsVm }
  /** One of our own parts, such as the conflict view. */
  | { readonly kind: "own"; readonly tree: VElement };

export interface NativeDialog {
  readonly id: string;
  readonly title: string;
  readonly blocks: readonly NativeBlock[];
  readonly buttons: readonly ButtonVm[];
  /** The button with the first focus. It is never one that removes something. */
  readonly focus: number;
  /** What Esc and the close button mean. It is never what a button that removes does. */
  readonly dismiss: Action;
  readonly wide: boolean;
}

export interface NativeMenuItem {
  readonly label: string;
  readonly icon: NativeIcon;
  readonly action: Action;
  readonly off: string | null;
  readonly danger: boolean;
}

export interface NativeSettingRow {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Opens under the description. */
  readonly more: string | null;
  readonly codes: DetailsVm | null;
  readonly toggle: { readonly on: boolean; readonly action: Action } | null;
  readonly buttons: readonly ButtonVm[];
}

export interface NativeSettings {
  readonly groups: readonly {
    /** Null for the first rows: no heading at the top. */
    readonly heading: string | null;
    readonly closed: boolean;
    readonly rows: readonly NativeSettingRow[];
  }[];
  readonly footer: string;
}

/** A list to choose one thing from, with what is typed. */
export interface NativeSuggest {
  readonly placeholder: string;
  readonly items: readonly string[];
  readonly action: string;
  /**
   * What is typed is offered too, as it is, when no item is the same: a folder this device does not
   * have yet can be named before the first sync.
   */
  readonly typed?: boolean;
}

export interface NativeOpen {
  /** Shows the next state of the same dialog. What was typed stays. */
  update(dialog: NativeDialog): void;
  close(): void;
}

/** What a person typed, by the fields' names. */
export type NativeValues = Readonly<Record<string, string>>;
export type NativeListener = (action: Action, values: NativeValues) => void;

export interface NativeUi {
  dialog(dialog: NativeDialog): NativeOpen;
  notice(notice: NoticeVm): { close(): void };
  menu(items: readonly NativeMenuItem[], event: unknown): void;
  suggest(suggest: NativeSuggest): void;
  settings(container: unknown, settings: NativeSettings): void;
  icon(element: unknown, name: NativeIcon): void;
}

const CLOSE: Action = { kind: "close" };

const text = (value: string, muted = false): NativeBlock => ({ kind: "text", text: value, muted });

const about = (label: string, state: StateText): NativeBlock => ({
  kind: "more",
  label,
  lines: [state.what, state.safe, state.todo],
});

export function confirmDialog(vm: ConfirmVm): NativeDialog {
  return {
    id: vm.id,
    title: vm.title,
    blocks: vm.body.map((line) => text(line)),
    buttons: [vm.safe, vm.act],
    focus: 0,
    dismiss: CLOSE,
    wide: false,
  };
}

export function heldDeleteDialog(vm: HeldDeletePromptVm): NativeDialog {
  return {
    id: "held-delete",
    title: vm.title,
    blocks: [
      text(vm.line, true),
      { kind: "files", paths: vm.paths, more: vm.more },
      about(MORE.status, vm),
    ],
    buttons: vm.buttons,
    focus: 0,
    dismiss: CLOSE,
    wide: false,
  };
}

/** The steps of connecting are one dialog that changes: what was typed is never lost. */
export function pairingDialog(vm: PairingVm): NativeDialog {
  const understand: NativeBlock[] =
    vm.understand === null
      ? []
      : [
          {
            kind: "toggle",
            label: NATIVE.understand,
            on: vm.understand.checked,
            action: { kind: "pair-understand" },
          },
        ];
  return {
    id: "pair",
    title: vm.title,
    blocks: [
      ...(vm.step <= PAIRING_STEPS
        ? [{ kind: "steps", step: vm.step, of: PAIRING_STEPS } as const]
        : []),
      ...vm.lead.map((line) => text(line, true)),
      ...(vm.rows.length === 0 ? [] : [{ kind: "facts", rows: vm.rows } as const]),
      ...(vm.facts.length === 0 ? [] : [{ kind: "points", lines: vm.facts } as const]),
      ...vm.fields.map((field) => ({ kind: "field", field }) as const),
      ...(vm.problem === null ? [] : [{ kind: "problem", text: vm.problem } as const]),
      ...understand,
      ...(vm.progress === null ? [] : [{ kind: "progress", progress: vm.progress } as const]),
      ...(vm.more.length === 0
        ? []
        : [{ kind: "more", label: MORE.firstSync, lines: vm.more } as const]),
      ...(vm.details === null ? [] : [{ kind: "codes", details: vm.details } as const]),
    ],
    buttons: vm.buttons,
    focus: 0,
    dismiss: { kind: "pair-cancel" },
    wide: false,
  };
}

/** The conflict view in a wide dialog. */
export function conflictDialog(vm: ConflictVm): NativeDialog {
  return ownDialog("conflict-window", vm.title, conflictView(vm, "in-dialog"));
}

/** A view of our own in a dialog of Obsidian. */
export function ownDialog(id: string, title: string, tree: VElement): NativeDialog {
  return {
    id,
    title,
    blocks: [{ kind: "own", tree }],
    buttons: [],
    focus: 0,
    dismiss: CLOSE,
    wide: true,
  };
}

export function shortcutsDialog(shortcuts: readonly Shortcut[], on: boolean): NativeDialog {
  const rows = new Map<string, string[]>();
  for (const s of shortcuts) {
    const keys = s.keys.split(" ").map((k) => KEY_NAMES[k] ?? k);
    rows.set(s.label, [...(rows.get(s.label) ?? []), keys.join(" ")]);
  }
  return {
    id: "shortcuts",
    title: NATIVE.shortcuts,
    blocks: [
      { kind: "facts", rows: [...rows].map(([label, keys]) => [label, keys.join(", ")] as const) },
      { kind: "toggle", label: NATIVE.singleKeys, on, action: { kind: "toggle-shortcuts" } },
    ],
    buttons: [{ label: NATIVE.close, action: CLOSE, style: "main", off: null }],
    focus: 0,
    dismiss: CLOSE,
    wide: false,
  };
}

/** All a status says, for those it says in two lines. */
export function statusDialog(vm: StatusVm): NativeDialog {
  return {
    id: "status",
    title: vm.headline,
    blocks: [
      ...[vm.what, vm.safe, vm.todo, ...vm.extra].map((line) => text(line)),
      ...(vm.details === null ? [] : [{ kind: "codes", details: vm.details } as const]),
    ],
    buttons: [{ label: NATIVE.close, action: CLOSE, style: "main", off: null }],
    focus: 0,
    dismiss: CLOSE,
    wide: false,
  };
}

/** The panel as a view of Obsidian: its name, its icon, and the actions of its header. */
export const PANEL_VIEW = {
  type: "itsyncs-sync",
  title: NATIVE.viewTitle,
  icon: LOGO_ICON,
  actions: [
    { label: BUTTON.syncNow, icon: "refresh-cw", action: { kind: "sync-now" } },
  ] as readonly { readonly label: string; readonly icon: NativeIcon; readonly action: Action }[],
} as const;

/** Every action of one item, for a right click or a long press. The same ones stand in the panel. */
export function itemMenu(vm: ItemVm): readonly NativeMenuItem[] {
  return vm.buttons.map((b) => ({
    label: b.label,
    icon: MENU_ICON[b.action.kind] ?? "info",
    action: b.action,
    off: b.off,
    danger: b.style === "danger",
  }));
}

/** What stands behind the dots of the panel's header. */
export function panelMenu(): readonly NativeMenuItem[] {
  const item = (label: string, icon: NativeIcon, kind: string): NativeMenuItem => ({
    label,
    icon,
    action: { kind },
    off: null,
    danger: false,
  });
  return [
    item(NATIVE.aboutStatus, "info", "about-status"),
    item(BUTTON.test, "scan-search", "test-connection"),
    item(CONFLICT_LIST, "files", "show-conflicts"),
    item(BUTTON.serverPage, "server", "open-server-page"),
    item(NATIVE.shortcuts, "keyboard", "show-shortcuts"),
    item(BUTTON.copyDetails, "files", "copy-details"),
    item(NATIVE.settings, "settings", "open-settings"),
  ];
}

const CONFLICT_LIST = "Show conflicts";

const MENU_ICON: Readonly<Record<string, NativeIcon>> = {
  "open-file": "file",
  "rename-file": "pencil",
  "sync-now": "refresh-cw",
  "update-plugin": "circle-arrow-up",
  "open-server-page": "server",
  "choose-keep-held": "archive",
  "ask-remove-copy": "trash-2",
  "choose-keep-all-held": "archive",
  "ask-remove-all-copies": "trash-2",
  "choose-download-again": "arrow-down",
  "choose-keep-missing": "file-question",
  "choose-folders": "folder",
};

function rowOf(row: SettingRowVm): NativeSettingRow {
  const time = row.time === null ? "" : ` ${NATIVE.connected(row.time.shown)}`;
  return {
    id: row.id,
    name: row.name,
    description: `${row.description}${row.time === null ? "" : "."}${time}`,
    more: row.more,
    codes: row.details,
    toggle: row.toggle === null ? null : { on: row.toggle, action: { kind: row.toggleAction } },
    buttons: row.buttons,
  };
}

/** A folder that is skipped is a row of its own, as Obsidian does with excluded files. */
function rowsOf(row: SettingRowVm): readonly NativeSettingRow[] {
  return [
    rowOf(row),
    ...row.paths.map(
      ({ path, line, button }): NativeSettingRow => ({
        id: `${row.id} ${path}`,
        name: cutMiddle(path, 56),
        description: line,
        more: null,
        codes: null,
        toggle: null,
        buttons: [{ ...button, style: "plain", short: NATIVE.undo }],
      }),
    ),
  ];
}

const STATUS_SHORT: Readonly<Record<string, string>> = {
  [BUTTON.openPanel]: BUTTON.showShort,
  [BUTTON.connect]: "Connect",
  [BUTTON.connectAgain]: "Connect",
  [BUTTON.update]: "Update",
  [BUTTON.copyDetails]: "Copy",
  [BUTTON.serverPage]: BUTTON.serverPageShort,
  "Resume sync": "Resume",
  "Read and choose": "Read",
  "Review first sync": "Review",
};

function statusRow(vm: StatusVm): NativeSettingRow {
  return {
    id: "status",
    name: vm.headline,
    description: vm.line,
    more: null,
    codes: null,
    toggle: null,
    buttons: vm.buttons.slice(0, 1).map((b) => ({ ...b, short: STATUS_SHORT[b.label] ?? b.label })),
  };
}

/** One screen: the status, the server and this device, the folders, and "Advanced", closed. */
export function nativeSettings(vm: SettingsVm): NativeSettings {
  const group = (heading: string | null, closed: boolean, rows: readonly SettingRowVm[]) =>
    rows.length === 0 ? [] : [{ heading, closed, rows: rows.flatMap(rowsOf) }];
  return {
    groups: [
      {
        heading: null,
        closed: false,
        rows: [
          statusRow(vm.status),
          // The status already says how many need the person, and shows them.
          ...vm.rows.filter((row) => row.id !== "needs-you").flatMap(rowsOf),
        ],
      },
      ...group(NATIVE.folders, false, vm.folders),
      ...group(NATIVE.advanced, true, vm.advanced),
    ],
    footer: vm.footer,
  };
}

/** Choosing a folder to skip. What skipping does is said before anything is chosen. */
export function folderSuggest(folders: readonly string[]): NativeSuggest {
  return { placeholder: NATIVE.chooseFolder, items: folders, action: "add-folder", typed: true };
}

/**
 * The folders a person may skip: each folder of the vault but the hidden ones, those skipped already,
 * and those inside a skipped one. Sorted, so the list does not move between two looks.
 */
export function skippableFolders(
  all: readonly string[],
  skipped: readonly string[],
): readonly string[] {
  const under = (path: string, folder: string): boolean =>
    path === folder || path.startsWith(`${folder}/`);
  return [...new Set(all)]
    .filter((path) => path !== "" && path !== "/")
    .filter((path) => !path.split("/").some((name) => name.startsWith(".")))
    .filter((path) => !skipped.some((folder) => under(path, folder)))
    .sort((a, b) => a.localeCompare(b));
}

/** The name of this device, typed again. What was typed stays while the dialog is open. */
export function renameDeviceDialog(name: string, problem: string | null): NativeDialog {
  return {
    id: "rename-device",
    title: DEVICE.renameTitle,
    blocks: [
      text(DEVICE.renameLead, true),
      {
        kind: "field",
        field: {
          id: "device-name",
          name: "deviceName",
          label: DEVICE.nameLabel,
          value: name,
          help: null,
          problem,
          required: true,
          kind: "text",
        },
      },
    ],
    buttons: [
      { label: DEVICE.rename, action: { kind: "save-device-name" }, style: "main", off: null },
      { label: DEVICE.cancel, action: CLOSE, style: "plain", off: null },
    ],
    focus: 0,
    dismiss: CLOSE,
    wide: false,
  };
}

/** Why a name can't be used, or null. The server asks the same (at most 100 signs one can see). */
export function deviceNameProblem(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed === "") return DEVICE.nameEmpty;
  if (trimmed.length > 100) return DEVICE.nameLong;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are what it looks for
  return /[\u0000-\u001f\u007f-\u009f]/.test(trimmed) ? DEVICE.nameSigns : null;
}

/**
 * The sizes a device may take. A phone's largest is what it can read at all (`ceiling`), and it has
 * no choice above it. Null is no limit.
 */
export function sizeLimitChoices(
  phone: boolean,
  ceiling: number | null,
): readonly (number | null)[] {
  const MB = 1_000_000;
  if (!phone || ceiling === null) return [50 * MB, 200 * MB, 1_000 * MB, null];
  return [...[5 * MB, 10 * MB, 20 * MB].filter((size) => size < ceiling), ceiling];
}

/** One button for each size this device may take. */
export function sizeLimitDialog(
  now: number | null,
  phone: boolean,
  ceiling: number | null,
): NativeDialog {
  const choices = sizeLimitChoices(phone, ceiling);
  return {
    id: "size-limit",
    title: DEVICE.limitTitle,
    blocks: [
      text(DEVICE.limitLead(phone)),
      text(DEVICE.limitKept, true),
      text(DEVICE.limitRaised, true),
    ],
    buttons: [
      ...choices.map(
        (limit): ButtonVm => ({
          label: limit === null ? DEVICE.noLimit : bytes(limit),
          action: { kind: "set-size-limit", target: limit === null ? "none" : String(limit) },
          style: "plain",
          off: limit === now ? DEVICE.limitNow : null,
        }),
      ),
      { label: DEVICE.cancel, action: CLOSE, style: "plain", off: null },
    ],
    focus: choices.length,
    dismiss: CLOSE,
    wide: false,
  };
}

/** A short message with one button that takes the last change back. */
export function undoNotice(text: string, undo: Action): NoticeVm {
  return {
    tone: "info",
    icon: "undo-2",
    title: null,
    text,
    button: { label: NATIVE.undo, action: undo, style: "plain", off: null },
    secondsShown: 15,
  };
}
