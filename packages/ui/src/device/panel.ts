/**
 * The side panel: the status, what needs the user, what is not on this device, and the activity.
 *
 * Answers all four questions of constitution X: Is my data safe? Is it synced? What went wrong and
 * what do I do? Can I undo this?
 */
import { logoMark } from "../logo.js";
import type { Shortcut } from "../shortcuts.js";
import { h, onePrimary, type VElement } from "../tree.js";
import {
  type ActivityEvent,
  type ActivityVm,
  activityModel,
  activityView,
  type InformationVm,
  informationModel,
  informationView,
} from "./activity.js";
import { type Closing, NO_CLOSING } from "./closing.js";
import type { DeviceFacts } from "./facts.js";
import { type GroupVm, groupView, needsYouModel, notHereModel } from "./items.js";
import { type StatusVm, statusHeaderView, statusModel } from "./status.js";
import { PANEL } from "./text.js";

/** Lines of the record the panel shows at first. */
export const PANEL_ACTIVITY = 30;

export interface PanelVm {
  readonly status: StatusVm;
  readonly groups: readonly GroupVm[];
  readonly information: InformationVm | null;
  readonly activity: ActivityVm | null;
  /** Nothing is listed: the status stands in the middle, and the record at the end. */
  readonly calm: boolean;
  /** The last of the waiting work has just ended, so the bands of the mark close once. */
  readonly joining: boolean;
}

/** `closing` is what `ClosingMoment` said of these facts. */
export function panelModel(
  facts: DeviceFacts,
  events: readonly ActivityEvent[],
  closing: Closing = NO_CLOSING,
  /** Lines of the record. "Show more" asks the host for more. */
  shown = PANEL_ACTIVITY,
): PanelVm {
  const all = statusModel(facts);
  // The panel is what "Show items" opens.
  const status = { ...all, buttons: all.buttons.filter((b) => b.action.kind !== "open-panel") };
  // Before a connection, or before the first report, the lists are not known to be complete.
  if (!facts.connected || facts.status === null) {
    return { status, groups: [], information: null, activity: null, calm: true, joining: false };
  }
  const needs = needsYouModel(facts);
  const notHere = notHereModel(facts);
  const information = informationModel(events, facts.host.dismissed, facts.clock);
  return {
    status,
    groups: [needs, ...(notHere === null ? [] : [notHere])],
    information,
    activity: activityModel(events, facts.clock, shown),
    calm: needs.items.length === 0 && notHere === null && information === null,
    joining: closing.moves,
  };
}

/** The mark, and where the notes are synced to. */
function headView(vm: PanelVm): VElement | null {
  const { place } = vm.status;
  if (place === null) return null;
  return h(
    "div",
    { class: "itsyncs-head" },
    logoMark({ small: true, joining: vm.joining }),
    h("span", { class: "itsyncs-help" }, place),
  );
}

/** The status says that nothing needs the person. An empty list does not say it again. */
export function panelView(vm: PanelVm): VElement {
  const [needs, ...rest] = vm.groups;
  return onePrimary(
    h(
      "div",
      { class: vm.calm ? "itsyncs-view is-calm" : "itsyncs-view" },
      h("h2", { class: "itsyncs-sr" }, PANEL.sync),
      headView(vm),
      statusHeaderView(vm.status, { joining: vm.joining, header: true }),
      needs === undefined || needs.items.length === 0 ? null : groupView(needs, "in-panel"),
      vm.information === null ? null : informationView(vm.information),
      rest.map((group) => groupView(group)),
      vm.activity === null ? null : activityView(vm.activity),
    ),
  );
}

/** Every action of the panel is also a command in Obsidian's command palette. */
export const DEVICE_COMMANDS = [
  { name: "Show sync status", action: { kind: "open-panel" } },
  { name: "Sync now", action: { kind: "sync-now" } },
  { name: "Connect to a server", action: { kind: "connect" } },
  { name: "Test the connection", action: { kind: "test-connection" } },
  { name: "Show conflicts", action: { kind: "show-conflicts" } },
  { name: "Show history of this note", action: { kind: "open-history" } },
  { name: "Copy details for support", action: { kind: "copy-details" } },
] as const;

/** Only while the focus is in the panel. No shortcut removes or decides anything. */
export const PANEL_SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", label: "Next item", action: { kind: "next-row" } },
  { keys: "ArrowDown", label: "Next item", action: { kind: "next-row" } },
  { keys: "k", label: "Previous item", action: { kind: "previous-row" } },
  { keys: "ArrowUp", label: "Previous item", action: { kind: "previous-row" } },
  { keys: "s", label: "Sync now", action: { kind: "sync-now" } },
  { keys: "?", label: "Show keyboard shortcuts", action: { kind: "show-shortcuts" } },
];
