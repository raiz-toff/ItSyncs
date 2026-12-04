/**
 * The alerts, the banner at the top of every page while sync is paused, and the health page.
 *
 * Answers (constitution X): Is my data safe? What went wrong, and what do I do?
 *
 * An alert has no time and no end in the core: the host adds when it arrived, and the words are in
 * the past. What stands now is read from the hold and the phase, never from an alert.
 */
import {
  actionsView,
  type BadgeVm,
  type ButtonVm,
  badgeView,
  button,
  buttonView,
  type ConfirmVm,
  count,
  type DetailsVm,
  detailsView,
  type EmptyVm,
  emptyView,
  exactTime,
  h,
  type IconName,
  icon,
  moreView,
  plural,
  relative,
  rowButtonView,
  rowView,
  stateTextView,
  type TimeText,
  type Tone,
  timeView,
  type VElement,
} from "@obsidockd/ui";
import { deviceStateKind } from "./devices.js";
import {
  ALERT_KINDS,
  type AlertFacts,
  type AlertKind,
  APP_ALERT_KINDS,
  type AppAlertKind,
  type CheckResult,
  type HealthCheckFacts,
  HOLD_REASONS,
  type HoldReason,
  type ServerFacts,
} from "./facts.js";
import { type MooringVm, mooringModel, mooringView } from "./mooring.js";
import {
  ALERT,
  APP_ALERT,
  BANNER,
  HOLD,
  PAGE_PROBLEM,
  type PageProblem,
  REFUSAL,
  type TitledText,
  UNKNOWN_ALERT,
  UNKNOWN_REFUSAL,
} from "./text.js";
import { vaultsModel } from "./vaults.js";

// Banner

export interface BannerVm extends TitledText {
  readonly tone: Tone;
  readonly buttons: readonly ButtonVm[];
}

function holdButtons(reason: HoldReason): ButtonVm[] {
  switch (reason) {
    case "restore-suspected":
      return [button("Confirm the restore", { kind: "ask-confirm-restore" }, "main")];
    case "wrong-volume":
      return [button("Use this folder", { kind: "ask-adopt-volume" })];
    case "journal-unusable":
    case "sequence-exhausted":
      return [button("Open recovery steps", { kind: "go-recovery-steps" }, "main")];
    case "rebuild-running":
      return [];
    default:
      return reason satisfies never;
  }
}

/** The one banner the owner must act on first. Null when nothing is paused. */
export function bannerModel(facts: ServerFacts): BannerVm | null {
  if (facts.hold !== null) {
    const known = (HOLD_REASONS as readonly string[]).includes(facts.hold.reason);
    return known
      ? { ...HOLD[facts.hold.reason], tone: "attention", buttons: holdButtons(facts.hold.reason) }
      : { ...BANNER.unknownHold, tone: "attention", buttons: [] };
  }
  if (facts.phase === "held") return { ...BANNER.unknownHold, tone: "attention", buttons: [] };
  if (facts.devicesWait) {
    return {
      ...BANNER.devicesWait,
      tone: "attention",
      buttons: [
        button("Confirm the device list", { kind: "ask-confirm-device-list" }, "main"),
        button("Look at the devices", { kind: "go-devices" }),
      ],
    };
  }
  const closed = facts.vaults.find((v) => v.closed);
  return closed === undefined
    ? null
    : { ...BANNER.vaultClosed(closed.name), tone: "attention", buttons: [] };
}

export function confirmRestoreModel(): ConfirmVm {
  return {
    id: "confirm-restore",
    title: "Was this server restored from a backup?",
    body: [
      "Confirm only if it was. Sync then continues after you confirm the device list.",
      "Each device compares all its files with the server. That check deletes nothing, and text on a device that this server does not have is sent to it.",
      "Devices that were connected before wait until you confirm the device list.",
    ],
    safe: button("Not now", { kind: "close" }, "plain"),
    act: button("Confirm the restore", { kind: "confirm-restore" }, "main"),
  };
}

export function adoptVolumeModel(summary: readonly string[]): ConfirmVm {
  return {
    id: "adopt-volume",
    title: "Use this folder as the storage?",
    body: [
      ...(summary.length === 0
        ? [
            "The server gave no summary of what is in this folder. On the server, open the data folder and look at its files before you continue.",
          ]
        : summary),
      "If the wrong disk is connected, choose Not now and connect the right one. Nothing is written until you confirm.",
    ],
    safe: button("Not now", { kind: "close" }, "main"),
    act: button("Use this folder", { kind: "adopt-volume" }, "danger"),
  };
}

export function confirmDeviceListModel(n: number): ConfirmVm {
  return {
    id: "confirm-device-list",
    title: plural(n, "Confirm {n} device?", "Confirm {n} devices?"),
    body: [
      "Every device in the list can sync again. Remove a device you no longer trust first.",
      "Each device compares all its files with the server. That check deletes nothing.",
    ],
    safe: button("Look at the list first", { kind: "go-devices" }, "plain"),
    act: button("Confirm the device list", { kind: "confirm-device-list" }, "main"),
  };
}

export function bannerView(vm: BannerVm): VElement {
  return h(
    "section",
    { class: "itsyncs-banner", "aria-labelledby": "banner-title" },
    icon("circle-pause", "itsyncs-tone-attention"),
    h(
      "div",
      { class: "itsyncs-body" },
      h("h2", { id: "banner-title", class: "itsyncs-panel-title" }, vm.title),
      h("p", { class: "itsyncs-reason" }, vm.line),
      moreView(MORE_LABEL, stateTextView(vm)),
    ),
    actionsView(vm.buttons),
  );
}

// Alerts

export interface AlertVm extends TitledText {
  readonly id: string;
  readonly tone: Tone;
  readonly icon: IconName;
  readonly time: TimeText;
  readonly buttons: readonly ButtonVm[];
  readonly details: DetailsVm;
}

export interface AlertsVm {
  readonly rows: readonly AlertVm[];
  readonly dismissAll: ButtonVm | null;
  readonly empty: EmptyVm | null;
}

const ALERT_LOOK: Readonly<
  Record<AlertKind, { readonly icon: IconName; readonly tone: Tone; readonly go: ButtonVm | null }>
> = {
  quota: {
    icon: "triangle-alert",
    tone: "attention",
    go: button("Open Vaults", { kind: "go-vaults" }),
  },
  "plain-file-failure": { icon: "hard-drive", tone: "attention", go: null },
  "restore-suspected": {
    icon: "circle-pause",
    tone: "attention",
    go: button("Go to the message at the top", { kind: "go-banner" }),
  },
  "unverified-value": {
    icon: "triangle-alert",
    tone: "attention",
    go: button("Open Devices", { kind: "go-devices" }),
  },
  "superseded-lineage": {
    icon: "triangle-alert",
    tone: "attention",
    go: button("Open Devices", { kind: "go-devices" }),
  },
  "lineage-replaced": {
    icon: "info",
    tone: "info",
    go: button("Open Devices", { kind: "go-devices" }),
  },
  "sequence-exhausted": {
    icon: "octagon-x",
    tone: "stopped",
    go: button("Open recovery steps", { kind: "go-recovery-steps" }),
  },
  "wrong-volume": {
    icon: "octagon-x",
    tone: "stopped",
    go: button("Go to the message at the top", { kind: "go-banner" }),
  },
  "journal-unusable": {
    icon: "octagon-x",
    tone: "stopped",
    go: button("Open recovery steps", { kind: "go-recovery-steps" }),
  },
  "commit-recheck-exhausted": { icon: "info", tone: "info", go: null },
  "disk-changes-held": {
    icon: "hard-drive",
    tone: "attention",
    go: button("Open Decisions", { kind: "go-decisions" }),
  },
  "conflict-copy-paths-exhausted": { icon: "files", tone: "attention", go: null },
};

function alertVm(alert: AlertFacts, facts: ServerFacts): AlertVm {
  const known = (ALERT_KINDS as readonly string[]).includes(alert.kind);
  const ofApp = (APP_ALERT_KINDS as readonly string[]).includes(alert.kind);
  const kind = alert.kind as AlertKind;
  const look = known
    ? ALERT_LOOK[kind]
    : { icon: "triangle-alert" as const, tone: "attention" as const, go: null };
  const text = known
    ? ALERT[kind]({
        vault: alert.vaultName === null ? "A vault" : `Vault "${alert.vaultName}"`,
        device: alert.deviceName === null ? "A device" : `"${alert.deviceName}"`,
        path: alert.path === null ? "a file" : `"${alert.path}"`,
        cause: alert.cause,
        edited: alert.edited,
        created: alert.created,
      })
    : ofApp
      ? APP_ALERT[alert.kind as AppAlertKind]({
          at: exactTime(alert.receivedAt, facts.clock),
          cause: alert.cause,
        })
      : UNKNOWN_ALERT;
  return {
    ...text,
    id: alert.id,
    tone: look.tone,
    icon: look.icon,
    time: relative(alert.receivedAt, facts.clock),
    buttons: [
      ...(look.go === null ? [] : [look.go]),
      button(`Dismiss: ${text.title}`, { kind: "dismiss-alert", target: alert.id }, "link"),
    ],
    details: {
      // Raw codes: the page shows them under "Details for support" alone.
      rows: [
        ["Alert code", alert.kind],
        ...(alert.cause === null ? [] : [["Cause code", alert.cause] as const]),
      ],
      copy: null,
    },
  };
}

export function alertsModel(facts: ServerFacts): AlertsVm {
  const rows = [...facts.alerts]
    .sort((a, b) => b.receivedAt - a.receivedAt)
    .map((a) => alertVm(a, facts));
  return {
    rows,
    dismissAll:
      rows.length > 1
        ? button(
            plural(rows.length, "Dismiss {n} alert", "Dismiss all {n}"),
            { kind: "dismiss-all-alerts" },
            "link",
          )
        : null,
    empty:
      rows.length === 0
        ? {
            text: "No alerts. When the server notices something about sync, a device or its disk, it shows up here.",
            button: null,
          }
        : null,
  };
}

/** Three or more of one kind are one line with a number, and open to each of them. */
const ALERT_GROUP_FROM = 3;

function alertRow(row: AlertVm): VElement {
  const [go] = row.buttons.filter((b) => b.style !== "link");
  const links = row.buttons.filter((b) => b.style === "link");
  return rowView({
    key: row.id,
    icons: [icon(row.icon, `itsyncs-tone-${row.tone}`)],
    title: row.title,
    sub: h("span", {}, row.line),
    end: timeView(row.time),
    act: go === undefined ? null : rowButtonView({ ...go, short: "Open" }, row.title),
    more: [stateTextView(row), actionsView(links), detailsView(row.details)],
  });
}

function alertGroup(rows: readonly AlertVm[]): VElement {
  const first = rows[0] as AlertVm;
  return rowView({
    key: `group-${first.title}`,
    icons: [icon(first.icon, `itsyncs-tone-${first.tone}`)],
    title: [first.title, h("span", { class: "itsyncs-number" }, count(rows.length))],
    sub: h("span", {}, first.line),
    end: timeView(first.time),
    act: null,
    more: h("ul", { class: "itsyncs-rows" }, rows.map(alertRow)),
  });
}

export function alertsView(vm: AlertsVm): VElement {
  const kinds = new Map<string, AlertVm[]>();
  for (const row of vm.rows) kinds.set(row.title, [...(kinds.get(row.title) ?? []), row]);
  return h(
    "section",
    { class: "itsyncs-block", "aria-labelledby": "alerts-title" },
    h(
      "div",
      { class: "itsyncs-page-head" },
      h("h1", { id: "alerts-title", class: "itsyncs-page-title" }, "Alerts"),
      vm.dismissAll === null ? null : actionsView([vm.dismissAll]),
    ),
    vm.empty === null ? null : emptyView(vm.empty),
    vm.rows.length === 0
      ? null
      : h(
          "ul",
          { class: "itsyncs-panel itsyncs-rows" },
          [...kinds.values()].flatMap((rows) =>
            rows.length < ALERT_GROUP_FROM ? rows.map(alertRow) : [alertGroup(rows)],
          ),
        ),
  );
}

// Health

export interface HealthRowVm {
  readonly id: string;
  readonly name: string;
  readonly badge: BadgeVm;
  readonly text: string;
}

export interface NeedVm {
  readonly id: string;
  readonly text: string;
  readonly safe: string;
  readonly button: ButtonVm;
}

export interface VaultLineVm {
  readonly id: string;
  readonly name: string;
  readonly text: string;
  readonly badge: BadgeVm;
}

export interface HealthVm {
  /** The one sentence on top. */
  readonly sentence: string;
  readonly tone: Tone;
  readonly lead: string;
  readonly mooring: MooringVm | null;
  readonly vaults: readonly VaultLineVm[];
  /** To the alerts, when there are any. */
  readonly alerts: ButtonVm | null;
  /** True while every check is fine or was not made: then the list is closed. */
  readonly quiet: boolean;
  readonly needs: readonly NeedVm[];
  readonly rows: readonly HealthRowVm[];
}

const CHECK_BADGE: Readonly<Record<CheckResult, BadgeVm>> = {
  ok: { tone: "good", icon: "circle-check", word: "OK" },
  attention: { tone: "attention", icon: "triangle-alert", word: "Needs attention" },
  stopped: { tone: "stopped", icon: "octagon-x", word: "Stopped" },
  "not-checked": { tone: "quiet", icon: "info", word: "Not checked" },
};

const CHECK_TEXT: Readonly<
  Record<HealthCheckFacts["id"], { readonly name: string; readonly todo: string }>
> = {
  "disk-space": { name: "Disk space", todo: "Free space on the server's disk." },
  "last-backup": { name: "Last backup", todo: "Make a backup of the server." },
  https: {
    name: "Secure connection",
    todo: "This page was opened without a secure connection, on the server itself. Devices need the address that starts with https.",
  },
  clock: { name: "Clock", todo: "Set the server's clock. A wrong clock changes no file." },
};

function checkRow(check: HealthCheckFacts): HealthRowVm {
  const { name, todo } = CHECK_TEXT[check.id];
  const parts =
    check.result === "not-checked"
      ? ["The server does not check this. Nothing is wrong because of it."]
      : [
          ...(check.found === null ? [] : [check.found]),
          ...(check.result === "ok" ? ["Nothing to do."] : [todo]),
        ];
  return { id: check.id, name, badge: CHECK_BADGE[check.result], text: parts.join(" ") };
}

function syncRow(facts: ServerFacts): HealthRowVm {
  const row = (result: CheckResult, text: string): HealthRowVm => ({
    id: "sync",
    name: "Sync",
    badge: CHECK_BADGE[result],
    text,
  });
  switch (facts.phase) {
    case "starting":
      return row(
        "not-checked",
        "The server is starting. Sync begins when it has checked its data. Nothing to do.",
      );
    case "held":
      return row("attention", "Sync is paused. The message at the top says why and what to do.");
    case "serving":
      return facts.vaults.some((v) => v.closed)
        ? row(
            "attention",
            "One vault is paused. The others sync normally. The message at the top says what to do.",
          )
        : row("ok", "Sync works normally. Nothing to do.");
    default:
      return facts.phase satisfies never;
  }
}

/** Everything that waits for the owner, most important first (components.md 9). */
function needsOf(facts: ServerFacts): NeedVm[] {
  const out: NeedVm[] = [];
  const add = (id: string, text: string, safe: string, b: ButtonVm): void => {
    out.push({ id, text, safe, button: b });
  };
  const banner = bannerModel(facts);
  if (banner !== null) {
    add("pause", banner.title, banner.safe, button("Show", { kind: "go-banner" }, "main"));
  }
  const pending = facts.holds.filter((hold) => hold.state === "pending").length;
  if (pending > 0) {
    add(
      "deletes",
      plural(pending, "{n} delete is waiting for you.", "{n} deletes are waiting for you."),
      "Nothing has been deleted on the server.",
      button("Review deletes", { kind: "go-decisions" }),
    );
  }
  const held = facts.findings.filter((f) => f.state === "held").length;
  if (held > 0) {
    add(
      "findings",
      plural(
        held,
        "{n} file changed in the server folder.",
        "{n} files changed in the server folder.",
      ),
      "These changes are not synced. Devices keep getting the versions from before.",
      button("Review files", { kind: "go-decisions" }),
    );
  }
  const full = facts.vaults.filter(
    (v) => v.bytesLimit !== null && v.bytesUsed !== null && v.bytesUsed >= v.bytesLimit,
  ).length;
  if (full > 0) {
    add(
      "full",
      plural(full, "{n} vault is full.", "{n} vaults are full."),
      "Devices keep the changes they have not sent.",
      button("Show vaults", { kind: "go-vaults" }),
    );
  }
  const disk = facts.checks.find((check) => check.id === "disk-space");
  if (disk !== undefined && (disk.result === "attention" || disk.result === "stopped")) {
    add(
      "disk",
      disk.result === "stopped"
        ? "The server's disk is nearly full. The server takes no new changes."
        : "The server's disk is getting full.",
      disk.result === "stopped"
        ? "Nothing was removed. Devices keep the changes they have not sent."
        : "Syncing still works. Nothing is removed.",
      button("Show storage", { kind: "go-vaults" }),
    );
  }
  const behind = facts.devices.filter((d) =>
    ["behind", "beyond-retention"].includes(deviceStateKind(d)),
  ).length;
  if (behind > 0) {
    add(
      "behind",
      plural(behind, "{n} device is behind.", "{n} devices are behind."),
      "No file is deleted because a device is behind.",
      button("Show devices", { kind: "go-devices" }),
    );
  }
  return out;
}

/** What is known at a glance: how many devices had every change, and when the newest one came. */
function leadOf(facts: ServerFacts): string {
  const total = facts.devices.length;
  if (total === 0) return "Add your first device to start syncing.";
  const current = facts.devices.filter((d) => deviceStateKind(d) === "up-to-date").length;
  const devices =
    current === 0
      ? "No device had every change when last seen."
      : current === total
        ? plural(
            total,
            "Your device had every change when it was last seen.",
            "All {n} devices had every change when they were last seen.",
          )
        : `${count(current)} of ${plural(total, "{n} device", "{n} devices")} had every change when last seen.`;
  const newest = Math.max(...facts.vaults.map((v) => v.lastChangeAt ?? 0), 0);
  return newest === 0
    ? devices
    : `${devices} Newest change: ${relative(newest, facts.clock).shown}.`;
}

export function healthModel(facts: ServerFacts): HealthVm {
  const needs = needsOf(facts);
  const n = needs.length;
  const rows = [syncRow(facts), ...facts.checks.map(checkRow)];
  const sentence =
    facts.phase === "held"
      ? "Sync is paused."
      : facts.phase === "starting"
        ? "The server is starting."
        : n > 0
          ? plural(n, "{n} thing needs attention.", "{n} things need attention.")
          : facts.devices.length === 0
            ? "Your server is ready."
            : "Nothing needs attention.";
  return {
    sentence,
    tone:
      n > 0 || facts.phase === "held" ? "attention" : facts.phase === "starting" ? "busy" : "good",
    lead: leadOf(facts),
    mooring: mooringModel(facts),
    vaults: vaultsModel(facts).vaults.map((v) => ({
      id: v.id,
      name: v.name,
      text: v.summary,
      badge: v.badge,
    })),
    alerts:
      facts.alerts.length === 0
        ? null
        : button(
            plural(facts.alerts.length, "See {n} alert", "See {n} alerts"),
            { kind: "go-alerts" },
            "link",
          ),
    needs,
    rows,
    quiet: rows.every((r) => r.badge.tone === "good" || r.badge.tone === "quiet"),
  };
}

const SENTENCE_ICON = {
  good: "circle-check",
  busy: "refresh-cw",
  attention: "triangle-alert",
} as const;

const CHECKS_QUIET = "Health";

export function healthView(vm: HealthVm): VElement {
  return h(
    "section",
    { class: "itsyncs-block", "aria-labelledby": "health-title" },
    h(
      "div",
      { class: "itsyncs-hero", "data-key": vm.sentence },
      h(
        "span",
        { class: `itsyncs-hero-mark itsyncs-tone-${vm.tone}` },
        icon(SENTENCE_ICON[vm.tone as keyof typeof SENTENCE_ICON] ?? "info"),
      ),
      h(
        "div",
        { class: "itsyncs-hero-words" },
        h("h1", { id: "health-title", class: "itsyncs-state-sentence" }, vm.sentence),
        h("p", { class: "itsyncs-lead" }, vm.lead),
      ),
    ),
    vm.needs.length === 0
      ? null
      : h(
          "ul",
          { class: "itsyncs-panel itsyncs-rows", "aria-label": "Needs attention" },
          vm.needs.map((need, i) =>
            rowView({
              key: need.id,
              icons: [icon("triangle-alert", "itsyncs-tone-attention")],
              title: need.text,
              sub: h("span", {}, need.safe),
              end: null,
              act: buttonView({ ...need.button, style: i === 0 ? "main" : "plain" }),
              more: null,
            }),
          ),
        ),
    vm.mooring === null ? null : mooringView(vm.mooring),
    vm.vaults.length === 0
      ? null
      : h(
          "ul",
          { class: "itsyncs-panel itsyncs-rows", "aria-label": "Vaults" },
          vm.vaults.map((v) =>
            rowView({
              key: v.id,
              icons: [icon("folder")],
              title: v.name,
              sub: h("span", {}, v.text),
              end: badgeView(v.badge),
              act: null,
              more: null,
            }),
          ),
        ),
    h(
      "details",
      { class: "itsyncs-panel itsyncs-closed", open: !vm.quiet },
      h(
        "summary",
        {},
        h("h2", { class: "itsyncs-panel-title" }, CHECKS_QUIET),
        vm.quiet ? badgeView(CHECK_BADGE.ok) : badgeView(CHECK_BADGE.attention),
        icon("chevron-right", "itsyncs-chevron"),
      ),
      h(
        "ul",
        { class: "itsyncs-rows" },
        vm.rows.map((row) =>
          rowView({
            key: row.id,
            icons: [],
            title: row.name,
            sub: h("span", {}, row.text),
            end: badgeView(row.badge),
            act: null,
            more: null,
          }),
        ),
      ),
    ),
    vm.alerts === null ? null : actionsView([vm.alerts]),
  );
}

// What a page says when something did not work

export interface PageMessageVm extends Pick<TitledText, "what" | "safe" | "todo"> {
  readonly button: ButtonVm;
}

/** An owner action the server refused, by its reason code. */
export function refusalModel(reason: string): PageMessageVm {
  return {
    ...(REFUSAL[reason] ?? UNKNOWN_REFUSAL),
    button: button("Load the page again", { kind: "reload" }),
  };
}

export function pageProblemModel(problem: PageProblem): PageMessageVm {
  const b: Readonly<Record<PageProblem, ButtonVm>> = {
    "cant-load": button("Try again", { kind: "reload" }, "main"),
    "connection-lost": button("Try again", { kind: "reload" }, "main"),
    "out-of-date": button("Load the page again", { kind: "reload" }, "main"),
    "signed-out": button("Sign in", { kind: "sign-in" }, "main"),
    "not-found": button("Open History", { kind: "go-history" }, "main"),
  };
  return { ...PAGE_PROBLEM[problem], button: b[problem] };
}

export function pageMessageView(vm: PageMessageVm): VElement {
  return h(
    "div",
    { class: "itsyncs-problem", role: "alert" },
    icon("triangle-alert", "itsyncs-tone-attention"),
    h(
      "div",
      { class: "itsyncs-body" },
      h("p", {}, h("strong", {}, vm.what)),
      h("p", { class: "itsyncs-text" }, vm.safe),
      h("p", { class: "itsyncs-text" }, vm.todo),
    ),
    actionsView([vm.button]),
  );
}

/** The label of what stands one step away. */
export const MORE_LABEL = "What this means";
