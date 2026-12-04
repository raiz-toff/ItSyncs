/**
 * The sync status indicator: the one place that says what sync is doing now.
 *
 * Answers (constitution X): Is it synced? What went wrong, and what do I do?
 *
 * The core's `nextStep` decides what an error is. `lastErrorCode` only adds detail, because the core
 * keeps the last error after its cause has gone. "Synced" is shown for the core's `synced` and for
 * nothing else (FR-107).
 */
import { baseName, cutMiddle, relativeTime } from "../format.js";
import { type IconName, icon } from "../icons.js";
import { logoMark } from "../logo.js";
import {
  actionsView,
  type ButtonVm,
  button,
  type DetailsVm,
  detailsView,
  iconButtonView,
  moreView,
  type ProgressVm,
  stateTextView,
  type Tone,
} from "../parts.js";
import { type Child, h, type VElement, withAction } from "../tree.js";
import type { DeviceFacts } from "./facts.js";
import { BUTTON, HEADLINE, type LabelledText, MORE, STATUS, STATUS_EXTRA } from "./text.js";

export const STATUS_KINDS = [
  "not-connected",
  "starting",
  "synced",
  "syncing",
  "sending",
  "transfer",
  "full-check",
  "offline",
  "disk-full",
  "setup-first",
  "rate-limited",
  "waiting-owner",
  "server-paused",
  "waiting",
  "needs-you",
  "unconfirmed",
  "update-needed",
  "connect-again",
  "another-copy",
  "stopped",
  "unknown",
] as const;
export type StatusKind = (typeof STATUS_KINDS)[number];

export interface StatusVm extends LabelledText {
  readonly kind: StatusKind;
  /** The one clear line. */
  readonly headline: string;
  readonly tone: Tone;
  readonly icon: IconName;
  /** True only while work really happens. */
  readonly turns: boolean;
  /** Items that need the user, shown beside a label that does not say so itself. */
  readonly attention: number;
  readonly extra: readonly string[];
  readonly progress: ProgressVm | null;
  /** Where the person's notes are synced to, when the host knows it. */
  readonly place: string | null;
  readonly buttons: readonly ButtonVm[];
  readonly details: DetailsVm | null;
}

/** The longest label in the status bar (components.md 1). */
export const LABEL_MAX = 34;

interface Base {
  readonly kind: StatusKind;
  readonly tone: Tone;
  readonly icon: IconName;
  readonly text: LabelledText;
  /** When it is not the label. */
  readonly headline?: string;
  readonly turns?: boolean;
  readonly progress?: ProgressVm;
  readonly buttons?: readonly ButtonVm[];
}

const syncNow = button(BUTTON.syncNow, { kind: "sync-now" });
const copyDetails = button(BUTTON.copyDetails, { kind: "copy-details" });
const connectAgain = button(BUTTON.connectAgain, { kind: "connect" }, "main");
const serverPage = button(BUTTON.serverPage, { kind: "open-server-page" });

function attentionCount(facts: DeviceFacts): number {
  const d = facts.status?.detail;
  return d === undefined ? 0 : d.blockedCount + d.heldCount + d.missingCount;
}

function errorBase(facts: DeviceFacts): Base {
  const detail = facts.status?.detail;
  const code = detail?.lastErrorCode ?? null;
  switch (detail?.nextStep) {
    case "update-app":
      return {
        kind: "update-needed",
        tone: "stopped",
        icon: "circle-arrow-up",
        text: STATUS.updateNeeded(),
        buttons: [button(BUTTON.update, { kind: "update-plugin" }, "main")],
      };
    case "pair-again":
      return code === "identity-conflict"
        ? {
            kind: "another-copy",
            tone: "stopped",
            icon: "unlink",
            text: STATUS.anotherCopy(),
            buttons: [connectAgain],
          }
        : {
            kind: "connect-again",
            tone: "stopped",
            icon: "unlink",
            text: STATUS.connectAgain(),
            buttons: [connectAgain],
          };
    case "report-problem":
      return {
        kind: "stopped",
        tone: "stopped",
        icon: "octagon-x",
        text: STATUS.stopped(),
        buttons: [button(BUTTON.copyDetails, { kind: "copy-details" }, "main")],
      };
    case "ask-owner-to-confirm-device":
      return {
        kind: "waiting-owner",
        tone: "quiet",
        icon: "circle-pause",
        text: STATUS.waitingOwner(),
        buttons: [serverPage, syncNow],
      };
    case "wait-for-owner":
      return {
        kind: "server-paused",
        tone: "quiet",
        icon: "circle-pause",
        text: STATUS.paused(facts.host.pauseReason),
        buttons: [serverPage, syncNow],
      };
    case "wait-and-retry":
      return {
        kind: "waiting",
        tone: "quiet",
        icon: "circle-pause",
        text: STATUS.waiting(),
        buttons: [syncNow],
      };
    case "resolve-blocked-items":
    case "review-held-items":
    case "review-missing-items":
      return {
        kind: "needs-you",
        tone: "attention",
        icon: "triangle-alert",
        // At least one: the core named a step for an item.
        text: STATUS.needsYou(Math.max(1, attentionCount(facts))),
        buttons: [button(BUTTON.openPanel, { kind: "open-panel" }, "main"), syncNow],
      };
    case "check-server":
      return {
        kind: "unconfirmed",
        tone: "attention",
        icon: "triangle-alert",
        text: STATUS.unconfirmed(),
        buttons: [
          button(BUTTON.syncNow, { kind: "sync-now" }, "main"),
          button(BUTTON.test, { kind: "test-connection" }),
        ],
      };
    default:
      // A code this version does not know is still shown, never hidden.
      return {
        kind: "unknown",
        tone: "attention",
        icon: "triangle-alert",
        text: STATUS.unknown(),
        buttons: [button(BUTTON.update, { kind: "update-plugin" }, "main")],
      };
  }
}

function syncingBase(facts: DeviceFacts): Base {
  const { fullCheck, transfer } = facts.host;
  const queue = facts.status?.detail.queueLength ?? 0;
  if (fullCheck !== null) {
    const { done, total } = fullCheck;
    const text = STATUS.fullCheck(fullCheck.reason, done, total);
    const known = done !== null && total !== null && total > 0;
    return {
      kind: "full-check",
      tone: "busy",
      icon: "scan-search",
      text,
      headline: HEADLINE.fullCheck,
      progress: {
        words: known ? HEADLINE.filesOf(done, total) : HEADLINE.filesNotKnown,
        percent: known ? Math.min(100, (done / total) * 100) : null,
      },
    };
  }
  if (transfer !== null) {
    const text = STATUS.transfer(transfer.direction, baseName(transfer.path), transfer.percent);
    return {
      kind: "transfer",
      tone: "busy",
      icon: transfer.direction === "upload" ? "arrow-up" : "arrow-down",
      text,
      headline: HEADLINE[transfer.direction],
      progress: {
        words: HEADLINE.partOf(baseName(transfer.path), transfer.percent),
        percent: transfer.percent,
      },
    };
  }
  return {
    kind: queue > 0 ? "sending" : "syncing",
    tone: "busy",
    icon: "refresh-cw",
    turns: true,
    text: queue > 0 ? STATUS.sending(queue) : STATUS.syncing(),
    headline: HEADLINE.syncing,
  };
}

function baseOf(facts: DeviceFacts): Base {
  if (!facts.connected) {
    return {
      kind: "not-connected",
      tone: "quiet",
      icon: "unlink",
      text: STATUS.notConnected(),
      buttons: [button(BUTTON.connect, { kind: "connect" }, "main")],
    };
  }
  // The host runs no sync, so the core's last status is from before.
  const { diskFull } = facts.host;
  if (diskFull !== null) {
    return {
      kind: "disk-full",
      tone: "attention",
      icon: "circle-pause",
      text: STATUS.diskFull(diskFull),
      headline: HEADLINE.diskFull,
      buttons: [button(BUTTON.tryNow, { kind: "sync-now" }, "main"), copyDetails],
    };
  }
  // A request the server turned down is no answer to the core, which then only knows "offline".
  const { serverSays } = facts.host;
  const state = facts.status?.state;
  if (serverSays !== null && state !== "synced" && state !== "error") {
    return serverSays === "setup-first"
      ? {
          kind: "setup-first",
          tone: "attention",
          icon: "circle-pause",
          text: STATUS.setupFirst(),
          buttons: [
            button(BUTTON.serverPage, { kind: "open-server-page" }, "main"),
            button(BUTTON.tryNow, { kind: "sync-now" }),
          ],
        }
      : {
          kind: "rate-limited",
          tone: "quiet",
          icon: "circle-pause",
          text: STATUS.rateLimited(),
          buttons: [syncNow],
        };
  }
  switch (state) {
    case undefined:
      return { kind: "starting", tone: "busy", icon: "refresh-cw", text: STATUS.starting() };
    case "synced":
      return {
        kind: "synced",
        tone: "good",
        icon: "circle-check",
        text: STATUS.synced(),
        buttons: [syncNow],
      };
    case "syncing":
      return syncingBase(facts);
    case "offline":
      return {
        kind: "offline",
        tone: "quiet",
        icon: "cloud-off",
        text: STATUS.offline(facts.status?.detail.queueLength ?? 0),
        headline: HEADLINE.offline,
        buttons: [
          button(BUTTON.tryNow, { kind: "sync-now" }, "main"),
          button(BUTTON.test, { kind: "test-connection" }),
        ],
      };
    case "error":
      return errorBase(facts);
    default:
      return {
        kind: "unknown",
        tone: "attention",
        icon: "triangle-alert",
        text: STATUS.unknown(),
        buttons: [copyDetails],
      };
  }
}

function extraLines(facts: DeviceFacts, kind: StatusKind, attention: number): string[] {
  const out: string[] = [];
  if (facts.status === null || !facts.connected) return out;
  const queue = facts.status.detail.queueLength;
  if (attention > 0 && kind !== "needs-you") out.push(STATUS_EXTRA.alsoNeedsYou(attention));
  if (facts.exclusions.length > 0) {
    out.push(STATUS_EXTRA.notOnDevice(facts.exclusions.length));
  }
  if (facts.host.lastCheckedMs !== null && (kind === "synced" || kind === "offline")) {
    out.push(STATUS_EXTRA.lastChecked(relativeTime(facts.host.lastCheckedMs, facts.clock)));
  }
  if (kind === "synced") out.push(STATUS_EXTRA.safeToClose);
  else if (queue > 0) out.push(STATUS_EXTRA.waitingWhenClosed(queue));
  return out;
}

function detailsOf(facts: DeviceFacts): DetailsVm | null {
  const status = facts.status;
  if (status === null || !facts.connected) return null;
  const { detail } = status;
  const rows: (readonly [string, string])[] = [["Status code", status.state]];
  if (detail.lastErrorCode !== null) rows.push(["Problem code", detail.lastErrorCode]);
  if (detail.nextStep !== null) rows.push(["Step code", detail.nextStep]);
  rows.push(["Changes waiting", String(detail.queueLength)]);
  return { rows, copy: button(BUTTON.copyDetails, { kind: "copy-details" }, "link") };
}

/** "Synced" is what the last check found, so its line is when that was. */
function syncedWords(facts: DeviceFacts): { readonly line: string } {
  const { lastCheckedMs } = facts.host;
  const left = facts.exclusions.length;
  const parts = [
    ...(lastCheckedMs === null
      ? []
      : [STATUS_EXTRA.checked(relativeTime(lastCheckedMs, facts.clock))]),
    ...(left === 0 ? [] : [STATUS_EXTRA.leftOut(left)]),
  ];
  return { line: parts.length === 0 ? STATUS.synced().line : parts.join(" ") };
}

function placeOf(facts: DeviceFacts): string | null {
  const { serverName, vaultName } = facts.host;
  if (!facts.connected || serverName === null || vaultName === null) return null;
  return STATUS_EXTRA.place(vaultName, serverName);
}

export function statusModel(facts: DeviceFacts): StatusVm {
  const base = baseOf(facts);
  const attention = facts.connected ? attentionCount(facts) : 0;
  const stands = base.kind === "needs-you" || base.tone === "stopped" || base.kind === "synced";
  const leftOut = facts.exclusions.length;
  return {
    ...base.text,
    ...(base.kind === "synced" ? syncedWords(facts) : {}),
    headline:
      base.kind === "synced" && leftOut === 0
        ? HEADLINE.everything
        : (base.headline ?? base.text.label),
    kind: base.kind,
    tone: base.tone,
    icon: base.icon,
    turns: base.turns ?? false,
    attention: stands ? 0 : attention,
    extra: extraLines(facts, base.kind, attention),
    progress: base.progress ?? null,
    place: placeOf(facts),
    buttons: base.buttons ?? [],
    details: detailsOf(facts),
  };
}

function statusIcon(vm: StatusVm): VElement {
  return icon(vm.icon, `itsyncs-tone-${vm.tone}${vm.turns ? " itsyncs-spin" : ""}`);
}

function attentionMark(vm: StatusVm): Child {
  if (vm.attention === 0) return null;
  return h(
    "span",
    { class: "itsyncs-status-extra" },
    icon("triangle-alert", "itsyncs-tone-attention"),
    h("span", { "aria-hidden": "true" }, String(vm.attention)),
    h("span", { class: "itsyncs-sr" }, STATUS_EXTRA.alsoNeedsYou(vm.attention)),
  );
}

function tooltip(vm: StatusVm): string {
  return `${vm.what} ${vm.safe} ${vm.todo}`;
}

/** The status bar item: a real button that opens the panel. Desktop only. */
export function statusBarView(vm: StatusVm): VElement {
  return withAction(
    h(
      "button",
      { type: "button", class: "itsyncs-status", title: tooltip(vm) },
      statusIcon(vm),
      h("span", { class: "itsyncs-sr" }, "Sync status: "),
      h("span", {}, cutMiddle(vm.label, LABEL_MAX)),
      attentionMark(vm),
    ),
    { kind: "open-panel" },
  );
}

/** The name of the ribbon action: the words, because the icon has none. */
export function ribbonName(vm: StatusVm, appName: string): string {
  const also = vm.attention > 0 ? `. ${STATUS_EXTRA.alsoNeedsYou(vm.attention)}` : "";
  return `${appName}: ${vm.label}${also}`;
}

/** The dot on the ribbon action: someone is needed, or sync has stopped. */
export function ribbonDot(vm: StatusVm): "attention" | "stopped" | null {
  if (vm.tone === "stopped") return "stopped";
  return vm.tone === "attention" || vm.attention > 0 ? "attention" : null;
}

/**
 * The first part of the side panel and of the settings. On a phone it carries the status: one line,
 * one reason, one action. Its height is the same in every state, so a change moves nothing below.
 */
export function statusHeaderView(
  vm: StatusVm,
  look: {
    /** All work has just ended: the bands of the mark close once. */
    readonly joining?: boolean;
    /** The view's header has "Sync now", so it does not stand here too. */
    readonly header?: boolean;
  } = {},
): VElement {
  // Offline is no problem to solve: trying again is there, and asks for nothing.
  const first = vm.buttons.find((b) => b.style === "main") ?? null;
  const main = vm.kind === "offline" ? null : first;
  const sync =
    look.header === true || main?.action.kind === "sync-now"
      ? null
      : (vm.buttons.find(isSync) ?? null);
  const rest = vm.buttons.filter((b) => b !== main && !isSync(b));
  return h(
    "div",
    { class: `itsyncs-hero itsyncs-hero-${vm.tone}`, "data-status": vm.kind },
    h(
      "span",
      {
        class: `itsyncs-hero-mark itsyncs-tone-${vm.tone}${look.joining === true ? " is-joining" : ""}`,
        "data-key": vm.icon,
      },
      // The tick is the state. While the moment lasts, the closing bands stand in its place.
      look.joining === true && vm.kind === "synced" ? logoMark({ joining: true }) : null,
      statusIcon(vm),
    ),
    h(
      "div",
      { class: "itsyncs-hero-words" },
      // A change is announced once. Stopped is announced at once. Progress numbers are not.
      h(
        "div",
        { role: vm.tone === "stopped" ? "alert" : "status" },
        h("p", { class: "itsyncs-hero-line", "data-key": vm.kind }, vm.headline),
        vm.progress === null ? h("p", { class: "itsyncs-hero-reason" }, vm.line) : null,
      ),
      vm.progress === null
        ? null
        : h("p", { class: "itsyncs-hero-reason", "data-key": "words" }, vm.progress.words),
      attentionMark(vm),
    ),
    sync === null
      ? null
      : h("div", { class: "itsyncs-hero-act" }, iconButtonView(sync, "refresh-cw")),
    // The place of the bar is kept in every state.
    h(
      "div",
      { class: "itsyncs-hero-bar", "data-key": "bar" },
      vm.progress === null || vm.progress.percent === null
        ? null
        : h("progress", {
            max: 100,
            value: Math.round(vm.progress.percent),
            "aria-label": vm.progress.words,
          }),
    ),
    main === null ? null : actionsView([main]),
    // A state that says it all in two lines has nothing to open. "About this status" has the rest.
    PLAIN.includes(vm.kind)
      ? null
      : moreView(
          MORE.status,
          stateTextView(vm),
          vm.extra.map((line) => h("p", { class: "itsyncs-text" }, line)),
          actionsView(rest),
          detailsView(vm.details, MORE.support),
        ),
  );
}

const isSync = (b: ButtonVm): boolean => b.action.kind === "sync-now";

const PLAIN: readonly StatusKind[] = [
  "not-connected",
  "starting",
  "synced",
  "syncing",
  "sending",
  "transfer",
  "full-check",
  "offline",
  "needs-you",
];
