/**
 * The settings screen: one screen with the server, the device, the status and "Advanced"
 * (constitution X). No heading at the top, and no heading with the word "settings".
 *
 * Answers: Is it synced? What went wrong, and what do I do?
 */
import { bytes, plural, relative, type TimeText } from "../format.js";
import type { NativeDialog } from "../native.js";
import { type ButtonVm, button, type ConfirmVm, type DetailsVm } from "../parts.js";
import type { DeviceFacts } from "./facts.js";
import { type StatusVm, statusModel } from "./status.js";
import { BUTTON, CONFLICT, DEVICE, FOLDERS, PANEL } from "./text.js";

export { CONFLICT, DEVICE, FOLDERS };

export interface SettingRowVm {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** What opens under the row. */
  readonly more: string | null;
  readonly time: TimeText | null;
  readonly paths: readonly {
    readonly path: string;
    /** What the folder holds back, or "" when it is not known. */
    readonly line: string;
    readonly button: ButtonVm;
  }[];
  readonly buttons: readonly ButtonVm[];
  readonly toggle: boolean | null;
  readonly toggleAction: string;
  readonly details: DetailsVm | null;
}

export interface SettingsVm {
  readonly status: StatusVm;
  readonly rows: readonly SettingRowVm[];
  readonly folders: readonly SettingRowVm[];
  readonly advanced: readonly SettingRowVm[];
  readonly footer: string;
}

const ROW = {
  more: null,
  time: null,
  paths: [],
  buttons: [],
  toggle: null,
  toggleAction: "",
  details: null,
} as const;

function serverRow(facts: DeviceFacts): SettingRowVm {
  const { serverName, vaultName } = facts.host;
  const description =
    serverName !== null && vaultName !== null
      ? `${serverName}, vault "${vaultName}"`
      : (serverName ?? "The address is not known.");
  return {
    ...ROW,
    id: "server",
    name: "Server",
    description,
    buttons: [
      { ...button(BUTTON.serverPage, { kind: "open-server-page" }), short: BUTTON.serverPageShort },
    ],
  };
}

function deviceRow(facts: DeviceFacts): SettingRowVm {
  const { deviceName, connectedAtMs } = facts.host;
  return {
    ...ROW,
    id: "device",
    name: "This device",
    description: deviceName ?? "This device has no name yet.",
    time: connectedAtMs === null ? null : relative(connectedAtMs, facts.clock),
    buttons: [button("Rename", { kind: "rename-device" })],
  };
}

/** What one skipped folder holds back, in one line. */
function folderLine(facts: DeviceFacts, path: string): string {
  const known = facts.host.folders[path];
  if (known === undefined) return "";
  return known.exists ? FOLDERS.notHere(known.notHere) : FOLDERS.gone;
}

function foldersRow(facts: DeviceFacts): SettingRowVm {
  const folders = facts.host.skippedFolders;
  const checking = facts.host.fullCheck !== null;
  return {
    ...ROW,
    id: "skipped-folders",
    name: FOLDERS.name,
    description: folders.length === 0 ? FOLDERS.none : FOLDERS.some,
    more: checking ? `${FOLDERS.duringCheck} ${FOLDERS.more}` : FOLDERS.more,
    paths: folders.map((path) => ({
      path,
      line: folderLine(facts, path),
      button: button(FOLDERS.syncAgain(path), { kind: "remove-folder", target: path }, "link"),
    })),
    buttons: [button(FOLDERS.add, { kind: "add-folder" })],
  };
}

/** Skipping a folder that holds changes not sent yet is asked first. Nothing is deleted either way. */
export function skipFolderModel(path: string, unsent: number): ConfirmVm {
  return {
    id: "skip-folder",
    title: FOLDERS.askTitle(path),
    body: FOLDERS.askBody(unsent),
    safe: button(FOLDERS.askKeep, { kind: "close" }, "main"),
    act: button(FOLDERS.askSkip, { kind: "skip-folder", target: path }, "plain"),
  };
}

/** Dialog for skipping a folder with unsent changes: keep syncing, skip after sending, or skip without sending. */
export function skipFolderDialog(path: string, unsent: number): NativeDialog {
  const vm = skipFolderModel(path, unsent);
  return {
    id: vm.id,
    title: vm.title,
    blocks: vm.body.map((text) => ({ kind: "text", text, muted: false })),
    buttons: [
      vm.safe,
      vm.act,
      button(FOLDERS.askSkipUnsent, { kind: "skip-folder-unsent", target: path }, "plain"),
    ],
    focus: 0,
    dismiss: { kind: "close" },
    wide: false,
  };
}

function advancedRows(facts: DeviceFacts): SettingRowVm[] {
  const { host, status } = facts;
  const limit = host.sizeLimitBytes;
  const details: (readonly [string, string])[] = [];
  if (host.softwareVersion !== null) details.push(["Plugin version", host.softwareVersion]);
  if (host.protocolVersion !== null) {
    details.push(["Sync version", String(host.protocolVersion)]);
  }
  if (status !== null) {
    details.push(["Problem code", status.detail.lastErrorCode ?? "None"]);
    details.push(["Changes waiting", String(status.detail.queueLength)]);
  }
  const rows: SettingRowVm[] = [
    {
      ...ROW,
      id: "size-limit",
      name: "Largest file on this device",
      description:
        limit === null
          ? "The limit is not known."
          : `Files larger than ${bytes(limit)} are not downloaded here. They are listed under "Not on this device".`,
      buttons: [button("Change", { kind: "set-size-limit" })],
    },
  ];
  if (host.platform === "desktop") {
    rows.push({
      ...ROW,
      id: "status-bar",
      name: "Show sync status in the status bar",
      description: "The sync panel shows the same.",
      toggle: host.showStatusBar,
      toggleAction: "set-status-bar",
    });
  }
  rows.push(
    {
      ...ROW,
      id: "closing",
      name: "Closing animation",
      description: "When everything is synced, the two halves of the icon close once.",
      toggle: host.closingAnimation,
      toggleAction: "set-closing",
    },
    {
      ...ROW,
      id: "support",
      name: "Details for support",
      description: "The details hold no text from your notes.",
      buttons: [{ ...button(BUTTON.copyDetails, { kind: "copy-details" }), short: "Copy" }],
      details: { rows: details, copy: null },
    },
    {
      ...ROW,
      id: "disconnect",
      name: "Disconnect this device",
      description: "Sync stops on this device. Your files stay here.",
      buttons: [button("Disconnect", { kind: "ask-disconnect" }, "danger")],
    },
  );
  return rows;
}

export function settingsModel(facts: DeviceFacts): SettingsVm {
  const footer = `${facts.host.appName} is not affiliated with Obsidian.`;
  const status = statusModel(facts);
  if (!facts.connected) return { status, rows: [], folders: [], advanced: [], footer };
  const needs = facts.blocked.length + facts.held.length + facts.missing.length;
  const rows = [serverRow(facts), deviceRow(facts)];
  if (needs > 0) {
    rows.push({
      ...ROW,
      id: "needs-you",
      name: PANEL.needsYou,
      description: plural(needs, "{n} item needs attention.", "{n} items need attention."),
      buttons: [{ ...button(BUTTON.openPanel, { kind: "open-panel" }), short: BUTTON.showShort }],
    });
  }
  return { status, rows, folders: [foldersRow(facts)], advanced: advancedRows(facts), footer };
}

/** Disconnecting keeps every file. Changes not sent yet are named, because they stay only here. */
export function disconnectModel(facts: DeviceFacts): ConfirmVm {
  const waiting = facts.status?.detail.queueLength ?? null;
  return {
    id: "disconnect",
    title: "Disconnect this device?",
    body: [
      "Sync stops on this device. Your files stay here. Nothing is deleted on the server.",
      waiting === null
        ? "Changes that were not sent stay in the files on this device only."
        : waiting === 0
          ? "No change is waiting to be sent."
          : plural(
              waiting,
              "{n} change was not sent yet. It stays in the files on this device only.",
              "{n} changes were not sent yet. They stay in the files on this device only.",
            ),
      "When you connect again, every file is compared with the server. The check deletes nothing.",
    ],
    safe: button("Stay connected", { kind: "close" }, "main"),
    act: button("Disconnect", { kind: "disconnect" }, "danger"),
  };
}
