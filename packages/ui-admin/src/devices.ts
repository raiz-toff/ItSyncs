/**
 * The Devices page.
 *
 * Answers (constitution X): Is it synced? What went wrong, and what do I do?
 *
 * Every state says what the device told the server the last time, with that time. A count of
 * changes is the server's own (FR-105), and a flag is the server's (FR-106).
 */
import {
  actionsView,
  type BadgeVm,
  type ButtonVm,
  badgeView,
  button,
  type ConfirmVm,
  count,
  type DetailsVm,
  detailsView,
  type EmptyVm,
  emptyView,
  h,
  type IconName,
  icon,
  keyValuesView,
  moreView,
  plural,
  relative,
  stateTextView,
  type TimeText,
  type Tone,
  timeView,
  type VElement,
} from "@obsidockd/ui";
import type { DeviceFacts, DeviceKind, ServerFacts } from "./facts.js";
import { menuView } from "./menu.js";
import {
  DEVICE,
  ITEMS_THERE,
  PROBLEM_THERE,
  REFUSED,
  REFUSED_CHECK,
  REFUSED_NOTHING,
  type TitledText,
} from "./text.js";

export const DEVICE_STATES = [
  "connected-again",
  "suspended",
  "never-seen",
  "beyond-retention",
  "behind",
  "not-known",
  "lagging",
  "up-to-date",
] as const;
export type DeviceStateKind = (typeof DEVICE_STATES)[number];

export interface DeviceRowVm extends TitledText {
  readonly id: string;
  readonly kind: DeviceStateKind;
  readonly icon: IconName;
  readonly name: string;
  readonly vault: string;
  readonly badge: BadgeVm;
  readonly behind: string;
  readonly waiting: string;
  readonly attention: string;
  readonly lastSeen: TimeText | null;
  readonly version: string;
  /** What it is, as it said when it paired, such as "Windows". */
  readonly platform: string;
  /** When it was connected to this server. */
  readonly connected: TimeText | null;
  /** Items on the device itself that wait for a person. */
  readonly needsThere: string | null;
  readonly notes: readonly string[];
  /** What the device reported of itself, as counts in plain words. */
  readonly counts: readonly (readonly [string, string])[];
  /** Raw codes, for "Details for support" alone. */
  readonly support: readonly (readonly [string, string])[];
  readonly details: DetailsVm;
  readonly buttons: readonly ButtonVm[];
}

export interface DevicesVm {
  readonly title: string;
  readonly rows: readonly DeviceRowVm[];
  readonly empty: EmptyVm | null;
  readonly add: ButtonVm;
}

export const KIND_ICON: Readonly<Record<DeviceKind, IconName>> = {
  phone: "smartphone",
  tablet: "tablet",
  laptop: "laptop",
  desktop: "monitor",
};

const BADGE: Readonly<Record<DeviceStateKind, { readonly tone: Tone; readonly icon: IconName }>> = {
  "connected-again": { tone: "quiet", icon: "unlink" },
  suspended: { tone: "attention", icon: "circle-pause" },
  "never-seen": { tone: "quiet", icon: "cloud-off" },
  "beyond-retention": { tone: "attention", icon: "triangle-alert" },
  behind: { tone: "attention", icon: "triangle-alert" },
  "not-known": { tone: "quiet", icon: "scan-search" },
  lagging: { tone: "quiet", icon: "refresh-cw" },
  "up-to-date": { tone: "good", icon: "circle-check" },
};

const PLATFORMS: Readonly<Record<string, string>> = {
  windows: "Windows",
  win32: "Windows",
  macos: "Mac",
  darwin: "Mac",
  linux: "Linux",
  android: "Android",
  ios: "iPhone or iPad",
  phone: "Phone",
  tablet: "Tablet",
  laptop: "Laptop",
  desktop: "Computer",
};

/** The words for what a device said it is. One this version does not know is shown as it came. */
export function platformName(platform: string | null): string {
  if (platform === null || platform === "") return "Not known";
  return PLATFORMS[platform] ?? platform;
}

export function deviceName(device: Pick<DeviceFacts, "name">): string {
  return device.name ?? "Device with no name";
}

export function deviceStateKind(device: DeviceFacts): DeviceStateKind {
  const { state, suspended } = device;
  if (typeof device.connectedAgainAs === "string") return "connected-again";
  if (suspended === true) return "suspended";
  if (state.lastContactAt === null) return "never-seen";
  if (state.flags.includes("beyond-retention")) return "beyond-retention";
  if (state.flags.includes("behind")) return "behind";
  if (state.lag === null) return "not-known";
  return state.lag === 0 ? "up-to-date" : "lagging";
}

function textFor(kind: DeviceStateKind, device: DeviceFacts): TitledText {
  const { lag, report } = device.state;
  switch (kind) {
    case "connected-again":
      return DEVICE.replaced(device.connectedAgainAs ?? "");
    case "suspended":
      return DEVICE.suspended();
    case "never-seen":
      return DEVICE.neverSeen();
    case "beyond-retention":
      return DEVICE.beyondRetention();
    case "behind":
      return DEVICE.behind(lag, report?.queueLength ?? 0);
    case "not-known":
      return DEVICE.notKnown();
    case "lagging":
      return DEVICE.lagging(lag ?? 0);
    case "up-to-date":
      return DEVICE.upToDate();
    default:
      return kind satisfies never;
  }
}

function refusalNote(device: DeviceFacts): string | null {
  const code = device.state.lastRejection;
  if (code === null || REFUSED_NOTHING.includes(code)) return null;
  return REFUSED[code] ?? REFUSED_CHECK;
}

function rowVm(device: DeviceFacts, facts: ServerFacts): DeviceRowVm {
  const { state } = device;
  const kind = deviceStateKind(device);
  const text = textFor(kind, device);
  const report = state.report;
  const items =
    report === null ? null : report.blockedCount + report.heldCount + report.missingCount;
  const refusal = refusalNote(device);
  const own =
    report !== null && report.lastErrorCode !== null && report.lastErrorCode !== state.lastRejection
      ? PROBLEM_THERE
      : null;
  const name = deviceName(device);
  const counts: (readonly [string, string])[] = [
    ["Files it can't sync", report === null ? "Not known" : count(report.blockedCount)],
    ["Changes kept on it, not sent", report === null ? "Not known" : count(report.heldCount)],
    ["Files missing on it", report === null ? "Not known" : count(report.missingCount)],
  ];
  const support: (readonly [string, string])[] = [
    ["Device", state.device],
    ["Last problem code it reported", report?.lastErrorCode ?? "none"],
    ["Last refusal code", state.lastRejection ?? "none"],
    ["Sync format version", report === null ? "Not known" : String(report.protocolVersion)],
  ];
  return {
    ...text,
    id: state.device,
    kind,
    icon: device.kind === null ? "monitor" : KIND_ICON[device.kind],
    name,
    vault: device.vaultName,
    badge: { ...BADGE[kind], word: text.title },
    behind:
      state.lag === null
        ? "Not known"
        : state.lag === 0
          ? "No"
          : plural(state.lag, "{n} change", "{n} changes"),
    waiting:
      report === null ? "Not known" : plural(report.queueLength, "{n} change", "{n} changes"),
    attention: items === null ? "Not known" : plural(items, "{n} item", "{n} items"),
    lastSeen: state.lastContactAt === null ? null : relative(state.lastContactAt, facts.clock),
    version: report?.softwareVersion || device.pluginVersion || "Not known",
    platform: platformName(device.platform ?? null),
    connected: device.connectedAt === null ? null : relative(device.connectedAt, facts.clock),
    needsThere:
      items === null || items === 0
        ? null
        : plural(
            items,
            "{n} item needs attention on this device.",
            "{n} items need attention on this device.",
          ),
    notes: [
      ...(items === null || items === 0 ? [] : [ITEMS_THERE(items)]),
      ...(refusal === null ? [] : [refusal]),
      ...(own === null ? [] : [own]),
    ],
    counts,
    support,
    details: { rows: [...counts, ...support], copy: null },
    buttons: [
      button(`Rename ${name}`, { kind: "rename-device", target: state.device }, "link"),
      button(`Remove ${name}`, { kind: "ask-remove-device", target: state.device }, "link"),
    ],
  };
}

export function devicesModel(facts: ServerFacts): DevicesVm {
  return {
    title: "Devices",
    // Those that need the owner first. The others keep their order.
    rows: facts.devices
      .map((d) => rowVm(d, facts))
      .sort((a, b) => Number(b.badge.tone === "attention") - Number(a.badge.tone === "attention")),
    empty:
      facts.devices.length === 0
        ? {
            text: "No devices yet. A device shows up here when it is connected. Add your first device to start syncing.",
            button: null,
          }
        : null,
    add: button("Add a device", { kind: "add-device" }, "main"),
  };
}

/** Removing ends the sync of one device. It deletes nothing on it, and can't. */
export function removeDeviceModel(device: DeviceFacts): ConfirmVm {
  const name = deviceName(device);
  const queue = device.state.report?.queueLength ?? null;
  return {
    id: "remove-device",
    title: `Remove "${name}"?`,
    body: [
      "It can no longer sync. Its files stay on that device, and the server keeps everything it has.",
      queue === null || queue === 0
        ? "Changes on it that the server has not received stay on that device only."
        : plural(
            queue,
            "It last reported {n} change to send. A change the server has not received stays on that device only.",
            "It last reported {n} changes to send. Changes the server has not received stay on that device only.",
          ),
      "To use it again, connect it again.",
    ],
    safe: button("Cancel", { kind: "close" }, "plain"),
    act: button("Remove device", { kind: "remove-device", target: device.state.device }, "danger"),
  };
}

const COLUMNS = ["Device", "Status", "Last seen"] as const;

function deviceRowView(vm: DeviceRowVm, index: number): VElement {
  return h(
    "tr",
    { "data-key": vm.id },
    h(
      "th",
      { scope: "row", class: "itsyncs-device" },
      h("span", { class: "itsyncs-device-name" }, icon(vm.icon), h("span", {}, vm.name)),
      h("span", { class: "itsyncs-help" }, vm.vault),
    ),
    h(
      "td",
      {},
      badgeView(vm.badge),
      vm.kind === "up-to-date" ? null : h("p", { class: "itsyncs-reason" }, vm.line),
      vm.needsThere === null ? null : h("p", { class: "itsyncs-reason" }, vm.needsThere),
      moreView(
        "More",
        stateTextView(vm),
        vm.notes.map((note) => h("p", { class: "itsyncs-text" }, note)),
        keyValuesView([
          ["Device type", vm.platform],
          ["Connected", vm.connected === null ? "Not known" : vm.connected.shown],
          ["Behind", vm.behind],
          ["Waiting to send", vm.waiting],
          ["Needs attention on it", vm.attention],
          ["Plugin version", vm.version],
        ]),
        detailsView(vm.details),
      ),
    ),
    h(
      "td",
      { class: "itsyncs-seen" },
      vm.lastSeen === null ? h("span", { class: "itsyncs-time" }, "Never") : timeView(vm.lastSeen),
      menuView(`device-menu-${index}`, `Actions for ${vm.name}`, vm.buttons),
    ),
  );
}

/** A line for each device: its name, where it stands, when it was seen. The rest opens under it. */
export function devicesView(vm: DevicesVm): VElement {
  return h(
    "section",
    { class: "itsyncs-block", "aria-labelledby": "devices-title" },
    h(
      "div",
      { class: "itsyncs-page-head" },
      h("h1", { id: "devices-title", class: "itsyncs-page-title" }, vm.title),
      actionsView([vm.add]),
    ),
    vm.empty === null ? null : emptyView(vm.empty),
    vm.rows.length === 0
      ? null
      : h(
          "table",
          { class: "itsyncs-panel itsyncs-table" },
          h("caption", { class: "itsyncs-sr" }, "The devices and where each one stands"),
          h(
            "thead",
            {},
            h(
              "tr",
              {},
              COLUMNS.map((name) => h("th", { scope: "col" }, name)),
            ),
          ),
          h("tbody", {}, vm.rows.map(deviceRowView)),
        ),
  );
}
