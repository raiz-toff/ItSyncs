/**
 * The tour: six journeys through the real screens, with invented data and the fake sources. What a
 * person taps here goes through the same actions the plugin and the server's pages will get.
 */
import { PRODUCT_NAME } from "@obsidockd/protocol";
import {
  type Action,
  type ActivityEvent,
  button,
  ClosingMoment,
  type ConfirmVm,
  confirmDialog,
  confirmView,
  conflictDialog,
  conflictModel,
  type DeviceFacts,
  disconnectModel,
  doneNotice,
  exactTime,
  FakeDeviceSource,
  h,
  type LiveView,
  live,
  type NoticeVm,
  nativeSettings,
  nextRow,
  noticeModel,
  PANEL_SHORTCUTS,
  PANEL_VIEW,
  type PairingFacts,
  pairingDialog,
  pairingModel,
  panelMenu,
  panelModel,
  panelView,
  removeAllCopiesModel,
  removeCopyModel,
  restoreVersionModel,
  type Shortcut,
  ShortcutReader,
  settingsModel,
  shortcutsDialog,
  shortcutsView,
  statusBarView,
  statusDialog,
  statusModel,
  type VElement,
  withTransition,
} from "@obsidockd/ui";
import {
  ago,
  conflictFacts,
  FAKE_CLOCK,
  FAKE_PAIRING,
  fakeBlocked,
  fakeEntry,
  fakeEvent,
  fakeExclusion,
  fakeFacts,
  fakeHeld,
  fakeHistory,
  fakeMissing,
  fakeStatus,
  HOUR,
  lookDialog,
  lookMenu,
  lookNotice,
  lookSettings,
  lookViewHeader,
  MINUTE,
} from "@obsidockd/ui/testing";
import {
  ADMIN_SHORTCUTS,
  type AddDeviceFacts,
  acceptHoldModel,
  addDeviceModel,
  addDeviceView,
  alertsModel,
  alertsView,
  type DeleteHoldFacts,
  decisionsModel,
  decisionsView,
  deleteGroupKey,
  devicesModel,
  devicesView,
  FakeServerSource,
  type HistoryFileFacts,
  healthModel,
  healthView,
  historyPageModel,
  historyPageView,
  type PageName,
  pageModel,
  pageView,
  type ServerFacts,
  selectedActions,
  vaultsModel,
  vaultsView,
} from "@obsidockd/ui-admin";
import { FAKE_QR, fakeDevice, fakeHold, fakeServer } from "../scenes.js";

const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
const lessMotion = (): boolean => matchMedia("(prefers-reduced-motion: reduce)").matches;

let taps = 0;
let timers: number[] = [];
let onAction: (action: Action, event: unknown) => void = () => {};
let views: LiveView[] = [];
let dialogView: LiveView | null = null;
let shortcutsOn = true;
let reader = new ShortcutReader([]);
let shortcutList: readonly Shortcut[] = [];

const later = (ms: number, run: () => void): void => {
  timers.push(window.setTimeout(run, ms));
};

const options = {
  onAction: (action: Action, event: unknown): void => {
    if (event instanceof MouseEvent || action.kind === "select-hold") tap();
    act(action, event);
  },
  frame: (run: () => void): void => {
    requestAnimationFrame(run);
  },
  onResize: (element: unknown, listener: () => void): (() => void) => {
    const observer = new ResizeObserver(listener);
    observer.observe(element as Element);
    return () => observer.disconnect();
  },
};

function tap(): void {
  taps += 1;
  $("taps").textContent = String(taps);
}

// What every host does: dialogs, shortcuts, moving between lines.

function act(action: Action, event: unknown): void {
  switch (action.kind) {
    case "close":
      closeDialog();
      break;
    case "show-shortcuts":
      showDialog(
        shortcutList === ADMIN_SHORTCUTS
          ? shortcutsView(shortcutList, shortcutsOn)
          : lookDialog(shortcutsDialog(shortcutList, shortcutsOn)),
      );
      return;
    case "toggle-shortcuts":
      shortcutsOn = !shortcutsOn;
      return;
    case "tour-menu":
      showDialog(
        h("dialog", { class: "tour-menu", "aria-label": "More options" }, lookMenu(panelMenu())),
      );
      return;
    case "about-status":
      about();
      return;
    case "open-settings":
      openSettings();
      return;
    case "set-closing":
      closingOn = !closingOn;
      return;
    case "next-row":
    case "previous-row":
      move(action.kind === "next-row" ? 1 : -1);
      return;
    case "next-difference":
    case "previous-difference":
      nextDifference(action.kind === "next-difference" ? 1 : -1);
      return;
  }
  onAction(action, event);
}

function move(by: 1 | -1): void {
  const rows = [
    ...$("stage").querySelectorAll<HTMLElement>(
      ".itsyncs-item summary, .itsyncs-item .itsyncs-pick, .itsyncs-closed > summary, .itsyncs-choose input",
    ),
  ].filter((row) => row.checkVisibility());
  const at = nextRow(rows.indexOf(document.activeElement as HTMLElement), by, rows.length);
  if (at !== null) rows[at]?.focus();
}

let difference = -1;
function nextDifference(by: 1 | -1): void {
  const lines = [
    ...$("stage").querySelectorAll<HTMLElement>(".itsyncs-line-this-device, .itsyncs-line-server"),
  ];
  difference = nextRow(difference, by, lines.length) ?? -1;
  lines[difference]?.scrollIntoView({ block: "nearest" });
}

function showDialog(tree: VElement): void {
  closeDialog();
  dialogView = live(document, tree, options);
  const dialog = dialogView.node as HTMLDialogElement;
  ($("stage").querySelector(".tour-inner, .preview-admin > .itsyncs-root") ?? $("stage")).append(
    dialog,
  );
  dialog.addEventListener("cancel", () => closeDialog());
  dialog.showModal();
}

const confirm = (vm: ConfirmVm): void =>
  showDialog(onPhoneOrPanel() ? lookDialog(confirmDialog(vm)) : confirmView(vm));

const onPhoneOrPanel = (): boolean => $("stage").querySelector(".tour-device") !== null;

function closeDialog(): void {
  const dialog = dialogView?.node as HTMLDialogElement | undefined;
  dialogView?.stop();
  dialogView = null;
  dialog?.close();
  dialog?.remove();
}

// Frames: a phone, a window of Obsidian, a browser with the server's pages.

function show(host: HTMLElement, tree: VElement): (tree: VElement) => void {
  const view = live(document, tree, options);
  views.push(view);
  host.replaceChildren(view.node as Node);
  return (next) => view.update(next);
}

interface Frame {
  readonly body: HTMLElement;
  readonly bar: HTMLElement;
  readonly notice: HTMLElement;
}

const THEMES = ["light", "dark", "contrast light", "contrast dark", "busy light", "busy dark"];
let theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";

function paint(): void {
  const [first, second] = theme.split(" ");
  const base = second ?? (first as string);
  const extra = second === undefined ? "" : ` theme-${first}`;
  for (const frame of document.querySelectorAll<HTMLElement>(".tour-device")) {
    frame.classList.remove("theme-light", "theme-dark", "theme-contrast", "theme-busy");
    frame.classList.add(...`theme-${base}${extra}`.split(" "));
  }
  document.documentElement.dataset.theme = base;
}

function div(className: string, ...children: readonly Node[]): HTMLElement {
  const node = document.createElement("div");
  node.className = className;
  node.append(...children);
  return node;
}

function deviceFrame(kind: "phone" | "desktop"): Frame {
  const body = div("tour-body");
  const notice = div("tour-notice");
  const bar = div("tour-bar");
  const root = div("tour-frame", notice, body, bar);
  const inner = div(kind === "phone" ? "tour-inner is-mobile" : "tour-inner", root);
  const frame = div(`preview-device tour-device tour-${kind}`, inner);
  $("stage").replaceChildren(frame);
  paint();
  return { body, notice, bar };
}

function adminFrame(): HTMLElement {
  const root = div("itsyncs-root");
  $("stage").replaceChildren(div("preview-admin tour-admin", root));
  paint();
  return root;
}

let events: ActivityEvent[] = [];
const ordinary = (): ActivityEvent[] => [
  fakeEvent("sent", { id: "s1", count: 3, atMs: ago(6 * MINUTE) }),
  fakeEvent("received", { id: "r1", atMs: ago(31 * MINUTE), path: "notes/garden.md" }),
  fakeEvent("received", { id: "r2", atMs: ago(84 * MINUTE), path: "notes/bread.md" }),
];

let typing = false;
let closingOn = true;

function panelFrame(kind: "phone" | "desktop", first: DeviceFacts) {
  const frame = deviceFrame(kind);
  const moment = new ClosingMoment();
  const set = (facts: DeviceFacts): DeviceFacts => ({
    ...facts,
    host: { ...facts.host, closingAnimation: closingOn },
  });
  let facts = set(first);
  moment.see(facts, { nowMs: performance.now(), typing, lessMotion: lessMotion() });
  let vm = panelModel(facts, events);
  const header = div("tour-header");
  frame.body.before(header);
  show(
    header,
    lookViewHeader(PANEL_VIEW.title, [
      ...PANEL_VIEW.actions,
      { label: "More options", icon: "ellipsis", action: { kind: "tour-menu" } },
    ]),
  );
  const draw = show(frame.body, h("div", { class: "itsyncs-root" }, panelView(vm)));
  const bar =
    kind === "desktop"
      ? show(frame.bar, h("div", { class: "itsyncs-root" }, statusBarView(vm.status)))
      : null;
  return {
    frame,
    facts: (): DeviceFacts => facts,
    set(next: DeviceFacts): void {
      facts = set(next);
      const closing = moment.see(facts, {
        nowMs: performance.now(),
        typing,
        lessMotion: lessMotion(),
      });
      vm = panelModel(facts, events, closing);
      if (closing.taps) navigator.vibrate?.(8);
      draw(h("div", { class: "itsyncs-root" }, panelView(vm)));
      bar?.(h("div", { class: "itsyncs-root" }, statusBarView(vm.status)));
      about = (): void => showDialog(lookDialog(statusDialog(statusModel(facts))));
      openSettings = (): void => showSettings(facts);
    },
  };
}

let about = (): void => {};
let openSettings = (): void => {};

function showSettings(facts: DeviceFacts): void {
  const tree = (): VElement =>
    h(
      "dialog",
      { class: "modal is-wide", "aria-labelledby": "settings-name" },
      h("h2", { id: "settings-name", class: "modal-title" }, PRODUCT_NAME),
      lookSettings(nativeSettings(settingsModel(facts))),
      withClose(),
    );
  showDialog(tree());
}

const withClose = (): VElement => ({
  ...h("button", { type: "button" }, "Close"),
  action: { kind: "close" },
});

function notify(frame: Frame, vm: NoticeVm | null): void {
  frame.notice.replaceChildren();
  if (vm === null) return;
  const view = live(document, lookNotice(vm), options);
  views.push(view);
  frame.notice.append(view.node as Node);
  if (vm.secondsShown !== null) later(vm.secondsShown * 1000, () => frame.notice.replaceChildren());
}

// The journeys

interface Journey {
  readonly id: string;
  readonly title: string;
  readonly lead: string;
  /** Taps before and after, and words on the way, as counted for the report. */
  readonly before: readonly [taps: number, words: number] | null;
  readonly after: readonly [taps: number, words: number] | null;
  readonly keys: readonly Shortcut[];
  start(): void;
  /** Things that happen around the person. */
  readonly world?: readonly (readonly [label: string, run: () => void])[];
}

function syncedFacts(): DeviceFacts {
  return fakeFacts({ host: { platform: "mobile", deviceName: "Phone" } });
}

// 1. First pairing on a phone

function startPairing(): void {
  events = [];
  const scan: AddDeviceFacts = {
    appName: PRODUCT_NAME,
    step: "code",
    vaults: [{ id: "vault-1", name: "Family" }],
    chosenVault: "vault-1",
    code: "K7M49QXT",
    link: "obsidian://example?server=https://home.example.net&code=0f3a9c51",
    qr: FAKE_QR,
    worksForMinutes: 10,
    deviceName: null,
    progress: null,
  };
  const root = adminFrame();
  root.append(div("itsyncs-main"));
  show(root.firstElementChild as HTMLElement, addDeviceView(addDeviceModel(scan)));
  worldButtons([
    ["Scan the code with the phone", () => pairOnPhone(2)],
    ["Type the code on the phone", () => pairOnPhone(1)],
  ]);
}

/** On a phone a dialog of Obsidian fills the screen. */
const asPage = (tree: VElement): VElement => ({ ...tree, attrs: { ...tree.attrs, open: true } });

function pairOnPhone(first: 1 | 2): void {
  let pairing: PairingFacts = {
    ...FAKE_PAIRING,
    step: first,
    deviceName: "Phone",
    localFiles: 0,
    secondCopies: 0,
  };
  const frame = deviceFrame("phone");
  const draw = show(frame.body, asPage(lookDialog(pairingDialog(pairingModel(pairing)))));
  const go = (step: PairingFacts["step"]): void =>
    withTransition(document, lessMotion(), () => {
      pairing = { ...pairing, step };
      draw(asPage(lookDialog(pairingDialog(pairingModel(pairing)))));
    });
  worldButtons([]);
  onAction = (action) => {
    if (action.kind === "pair-next") go(pairing.step === 1 ? 2 : 3);
    if (action.kind === "pair-back") go(1);
    if (action.kind === "pair-cancel") startPairing();
    if (action.kind === "pair-start") firstSync();
  };
}

function firstSync(): void {
  const total = 8312;
  const at = (done: number): DeviceFacts =>
    fakeFacts({
      status: fakeStatus("syncing"),
      host: {
        platform: "mobile",
        fullCheck: { reason: "first-sync", done, total },
        lastCheckedMs: FAKE_CLOCK.nowMs,
      },
    });
  const panel = panelFrame("phone", at(0));
  onAction = () => {};
  let done = 0;
  const step = (): void => {
    done = Math.min(total, done + 277);
    if (done < total) {
      panel.set(at(done));
      later(90, step);
    } else {
      panel.set(fakeFacts({ host: { platform: "mobile", lastCheckedMs: FAKE_CLOCK.nowMs } }));
    }
  };
  later(600, step);
}

// 2. Daily use

function startDaily(): void {
  events = ordinary();
  const panel = panelFrame("desktop", fakeFacts());
  onAction = (action) => {
    if (action.kind !== "sync-now") return;
    panel.set(fakeFacts({ status: fakeStatus("syncing") }));
    later(1400, () => panel.set(fakeFacts({ host: { lastCheckedMs: FAKE_CLOCK.nowMs } })));
  };
  worldButtons([
    [
      "Type in a note while it syncs",
      () => {
        typing = true;
        panel.set(fakeFacts({ status: fakeStatus("syncing", { queueLength: 1 }) }));
        later(1200, () => {
          panel.set(fakeFacts({ host: { lastCheckedMs: FAKE_CLOCK.nowMs } }));
          typing = false;
        });
      },
    ],
    [
      "Write a note",
      () => {
        panel.set(fakeFacts({ status: fakeStatus("syncing", { queueLength: 1 }) }));
        later(1200, () => {
          events = [
            fakeEvent("sent", { id: `s${taps}${events.length}`, atMs: FAKE_CLOCK.nowMs }),
            ...events,
          ];
          panel.set(fakeFacts({ host: { lastCheckedMs: FAKE_CLOCK.nowMs } }));
        });
      },
    ],
  ]);
}

// 3. Offline and back

function startOffline(): void {
  events = ordinary();
  const panel = panelFrame("phone", syncedFacts());
  let waiting = 0;
  const offline = (): void =>
    panel.set(
      fakeFacts({
        status: fakeStatus("offline", { queueLength: waiting }),
        host: { platform: "mobile" },
      }),
    );
  const back = (): void => {
    const send = (): void => {
      if (waiting === 0) {
        panel.set(fakeFacts({ host: { platform: "mobile", lastCheckedMs: FAKE_CLOCK.nowMs } }));
        return;
      }
      panel.set(
        fakeFacts({
          status: fakeStatus("syncing", { queueLength: waiting }),
          host: { platform: "mobile" },
        }),
      );
      waiting -= 1;
      later(700, send);
    };
    send();
  };
  onAction = (action) => {
    if (action.kind === "sync-now") {
      panel.set(fakeFacts({ status: fakeStatus("syncing"), host: { platform: "mobile" } }));
      later(900, offline);
    }
  };
  worldButtons([
    ["Lose the connection", offline],
    [
      "Write a note",
      () => {
        waiting += 1;
        offline();
      },
    ],
    ["Connection is back", back],
  ]);
}

// 4. A conflict

function startConflict(): void {
  const conflict = fakeEvent("conflict-copy", {
    id: "conflict",
    atMs: ago(2 * MINUTE),
    otherPath: "notes/plan (second copy).md",
  });
  events = [conflict, ...ordinary()];
  const panel = panelFrame("desktop", fakeFacts());
  notify(panel.frame, noticeModel(conflict));
  const [first] = conflictFacts();
  const facts = first?.[1];
  const done = (text: string): void => {
    closeDialog();
    panel.set(fakeFacts({ host: { dismissed: ["conflict"] } }));
    notify(panel.frame, doneNotice(text));
  };
  const listen = (): void => {
    onAction = (action) => {
      switch (action.kind) {
        case "compare": {
          if (facts === undefined) return;
          difference = -1;
          showDialog(lookDialog(conflictDialog(conflictModel(facts))));
          return;
        }
        case "keep-both":
          done("Both versions were kept.");
          return;
        case "use-this-device":
          done("This device's version is used. The other one was deleted like any other file.");
          return;
        case "use-server":
          done("The server's version is used. The other one was deleted like any other file.");
          return;
        case "dismiss":
          panel.set(fakeFacts({ host: { dismissed: ["conflict"] } }));
          return;
        case "close-notice":
          panel.frame.notice.replaceChildren();
      }
    };
  };
  listen();
  worldButtons([]);
}

// 5 and 6: the server's pages

const FILES: readonly HistoryFileFacts[] = [
  ...["notes/plan.md", "notes/garden.md", "recipes/bread.md", "Daily/2026-11-29.md"].map(
    (path, i) => ({ id: path, path, deleted: i === 2, changedAt: ago((i * 3 + 1) * HOUR) }),
  ),
  ...Array.from({ length: 4996 }, (_, i) => {
    const day = String((i % 28) + 1).padStart(2, "0");
    const path =
      i % 3 === 0
        ? `Projects/House/${i + 1} measurements of the rooms.md`
        : i % 3 === 1
          ? `Daily/2025-${String((i % 12) + 1).padStart(2, "0")}-${day} ${i}.md`
          : `notes/reading/${i + 1}.md`;
    return { id: path, path, deleted: i % 97 === 0, changedAt: ago((i + 14) * HOUR) };
  }),
];

const DEVICES = [
  fakeDevice(),
  fakeDevice({ device: "device-2" }, { name: "Phone", kind: "phone" }),
  fakeDevice(
    { device: "device-3", lag: 14, lastContactAt: ago(3 * HOUR) },
    { name: "Kitchen tablet", kind: "tablet" },
  ),
];

function adminApp(first: PageName, facts: ServerFacts): void {
  const source = new FakeServerSource(facts);
  let page = first;
  let selected: string[] = [];
  let find = "";
  let chosen: string | null = null;
  let work: ServerFacts["holdWork"] = {};
  let entries = Array.from({ length: 8 }, (_, i) =>
    fakeEntry({
      id: `entry-${i}`,
      revision: `version-${i}`,
      kind: i === 7 ? "create" : i === 3 ? "merge" : "edit",
      atMs: ago(i * 9 * HOUR + 2 * HOUR),
      current: i === 0,
      deviceName: i % 2 === 0 ? "Laptop" : "Phone",
      sizeBytes: 4200 - i * 180,
    }),
  );
  const content = (now: ServerFacts): VElement => {
    switch (page) {
      case "health":
        return healthView(healthModel(now));
      case "devices":
        return devicesView(devicesModel(now));
      case "vaults":
        return vaultsView(vaultsModel(now));
      case "decisions":
        return decisionsView(decisionsModel(now, selected));
      case "alerts":
        return alertsView(alertsModel(now));
      case "history":
        return historyPageView(
          historyPageModel({
            clock: FAKE_CLOCK,
            find,
            files: FILES.filter((f) => f.path.toLowerCase().includes(find.toLowerCase())),
            chosen,
            history:
              chosen === null
                ? null
                : fakeHistory({
                    path: chosen,
                    deleted:
                      FILES.find((f) => f.id === chosen)?.deleted === true && entries.length === 8,
                    entries,
                  }),
          }),
        );
      default:
        return page satisfies never;
    }
  };
  const tree = (): VElement => {
    const now = { ...source.facts(), holdWork: work };
    const body = content(now);
    return pageView(pageModel(now, page), {
      ...body,
      attrs: { ...body.attrs, "data-key": page },
    });
  };
  const draw = show(adminFrame(), tree());
  const render = (): void => draw(tree());
  const go = (next: PageName): void => {
    if (next === page) return;
    page = next;
    withTransition(document, lessMotion(), render);
  };
  const decide = (
    decision: "accept" | "restore",
    actions: readonly Action[],
    key: string,
  ): void => {
    const total = actions.length;
    let done = 0;
    const step = (): void => {
      done = Math.min(total, done + Math.max(1, Math.ceil(total / 24)));
      work = done < total ? { [key]: { decision, done, total } } : {};
      if (done < total) later(60, step);
      else {
        for (const action of actions) source.act(action);
        selected = [];
      }
      render();
    };
    step();
  };
  const groupActions = (kind: string, key: string): Action[] =>
    source
      .facts()
      .holds.filter((hold) => hold.state === "pending" && deleteGroupKey(hold) === key)
      .map((hold) => ({ kind, target: hold.holdId }));
  onAction = (action, event) => {
    const target = action.target ?? "";
    switch (action.kind) {
      case "go-health":
      case "go-devices":
      case "go-vaults":
      case "go-decisions":
      case "go-history":
      case "go-alerts":
        closeDialog();
        go(action.kind.slice(3) as PageName);
        return;
      case "find-file":
        if (
          event instanceof InputEvent ||
          (event as Event | null)?.target instanceof HTMLInputElement
        ) {
          find = ((event as Event).target as HTMLInputElement).value;
          render();
        } else {
          go("history");
          later(60, () => $("stage").querySelector<HTMLInputElement>("#find-file")?.focus());
        }
        return;
      case "choose-file":
        chosen = target;
        render();
        if ($("stage").clientWidth < 860) {
          $("stage").querySelector(".itsyncs-versions-of")?.scrollIntoView({ block: "start" });
        }
        return;
      case "ask-restore-version": {
        const entry = entries.find((e) => e.revision === target);
        if (entry?.atMs != null && chosen !== null) {
          confirm(restoreVersionModel(chosen, exactTime(entry.atMs, FAKE_CLOCK), target));
        }
        return;
      }
      case "restore-version":
        closeDialog();
        entries = [
          fakeEntry({
            id: `restored-${entries.length}`,
            kind: "restore",
            origin: "restore",
            deviceName: null,
            revision: `restored-${entries.length}`,
            atMs: FAKE_CLOCK.nowMs,
            current: true,
          }),
          ...entries.map((e) => ({ ...e, current: false })),
        ];
        withTransition(document, lessMotion(), render);
        return;
      case "select-hold":
        selected = selected.includes(target)
          ? selected.filter((id) => id !== target)
          : [...selected, target];
        render();
        return;
      case "select-all-holds":
        selected = groupActions("", target).map((a) => a.target ?? "");
        render();
        return;
      case "clear-selection":
        selected = [];
        render();
        return;
      case "restore-hold":
        decide("restore", groupActions("restore-hold", target), target);
        return;
      case "restore-selected":
        decide("restore", selectedActions(action, selected, source.facts()), target);
        return;
      case "ask-accept-hold":
        confirm(acceptHoldModel(groupActions("", target).length, target));
        return;
      case "ask-accept-selected":
        confirm(acceptHoldModel(selected.length, target, "accept-selected"));
        return;
      case "accept-hold":
        closeDialog();
        decide("accept", groupActions("accept-hold", target), target);
        return;
      case "accept-selected":
        closeDialog();
        decide("accept", selectedActions(action, selected, source.facts()), target);
    }
  };
  $("stage").addEventListener("click", (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>(".itsyncs-menu-link");
    if (link === null) return;
    event.preventDefault();
    tap();
    go(link.hash.slice(1) as PageName);
  });
}

const HOLDS: readonly DeleteHoldFacts[] = Array.from({ length: 320 }, (_, i) =>
  fakeHold({
    holdId: `hold-${i}`,
    path: i < 290 ? `Projects/Old/${i + 1} draft.md` : `Inbox/${i + 1}.md`,
    askedAt: ago(5 * MINUTE),
  }),
);

function startHeld(): void {
  adminApp("health", fakeServer({ devices: DEVICES, holds: HOLDS }));
  worldButtons([]);
}

function startHistory(): void {
  adminApp("health", fakeServer({ devices: DEVICES.slice(0, 2) }));
  worldButtons([]);
}

// 7. Long lists

function startLong(): void {
  events = [];
  const n = 5000;
  const facts = fakeFacts({
    status: fakeStatus("error", {
      nextStep: "review-held-items",
      heldCount: n,
      missingCount: 3,
      blockedCount: 1,
    }),
    held: Array.from({ length: n }, (_, i) => fakeHeld(`archive/2019/${i + 1} old note.md`)),
    missing: ["bread", "soup", "cake"].map((name) => fakeMissing(`recipes/${name}.md`)),
    blocked: [fakeBlocked("path-collision", "Daily/N.md")],
    exclusions: Array.from({ length: n }, (_, i) =>
      fakeExclusion("placeholder", `media/video ${i + 1}.mp4`),
    ),
  });
  const source = new FakeDeviceSource(facts);
  const panel = panelFrame("desktop", facts);
  source.subscribe(() => panel.set(source.facts()));
  onAction = (action) => {
    if (action.kind === "ask-remove-all-copies") confirm(removeAllCopiesModel(n));
    else if (action.kind === "ask-remove-copy") confirm(removeCopyModel(action.target ?? ""));
    else if (action.kind === "ask-disconnect") confirm(disconnectModel(facts));
    else {
      if (action.kind.startsWith("choose-")) closeDialog();
      source.act(action);
    }
  };
  worldButtons([]);
}

const JOURNEYS: readonly Journey[] = [
  {
    id: "pairing",
    title: "First pairing on a phone",
    lead: "The server shows a code. The phone scans it, and the first sync starts after two taps.",
    before: [5, 224],
    after: [2, 95],
    keys: [],
    start: startPairing,
  },
  {
    id: "daily",
    title: "Daily use when all is well",
    lead: "One line and when it was checked. Everything else is one step away.",
    before: [0, 87],
    after: [0, 14],
    keys: PANEL_SHORTCUTS,
    start: startDaily,
  },
  {
    id: "offline",
    title: "Offline and back",
    lead: "Lose the connection, write, and come back. Nothing has to be tapped, and nothing jumps.",
    before: [0, 281],
    after: [0, 42],
    keys: PANEL_SHORTCUTS,
    start: startOffline,
  },
  {
    id: "conflict",
    title: "A conflict",
    lead: "From the notice or the panel to the difference, with the safe choice first.",
    before: [2, 250],
    after: [2, 93],
    keys: PANEL_SHORTCUTS,
    start: startConflict,
  },
  {
    id: "held",
    title: "A held delete on the server",
    lead: "320 deletes wait. Keep them all with one button, or choose among them.",
    before: [2, 199],
    after: [2, 164],
    keys: ADMIN_SHORTCUTS,
    start: startHeld,
  },
  {
    id: "restore",
    title: "Restore a note from history",
    lead: "Find one of 5,000 files, and put a version back.",
    before: [3, 197],
    after: [4, 146],
    keys: ADMIN_SHORTCUTS,
    start: startHistory,
  },
  {
    id: "long",
    title: "5,000 old copies",
    lead: "Open the lists and scroll. Some 30 rows are in the page at a time.",
    before: null,
    after: null,
    keys: PANEL_SHORTCUTS,
    start: startLong,
  },
];

function worldButtons(list: readonly (readonly [label: string, run: () => void])[]): void {
  $("world").replaceChildren(
    ...list.map(([label, run]) => {
      const node = document.createElement("button");
      node.type = "button";
      node.textContent = label;
      node.addEventListener("click", run);
      return node;
    }),
  );
  $("world-box").hidden = list.length === 0;
}

let current = JOURNEYS[0] as Journey;

function begin(journey: Journey): void {
  closeDialog();
  for (const id of timers) clearTimeout(id);
  timers = [];
  for (const view of views) view.stop();
  views = [];
  onAction = () => {};
  current = journey;
  taps = 0;
  $("taps").textContent = "0";
  $("title").textContent = journey.title;
  $("lead").textContent = journey.lead;
  const said = (at: readonly [number, number]): string => `${at[0]} taps, ${at[1]} words`;
  $("numbers").textContent =
    journey.before === null || journey.after === null
      ? ""
      : `Before: ${said(journey.before)}. Now: ${said(journey.after)}.`;
  shortcutList = journey.keys;
  reader = new ShortcutReader(journey.keys);
  for (const link of document.querySelectorAll<HTMLElement>("[data-journey]")) {
    if (link.dataset.journey === journey.id) link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
  }
  // A fresh stage has no listeners of the journey before.
  const old = $("stage");
  old.replaceWith(Object.assign(old.cloneNode(false), {}));
  journey.start();
}

function startTour(): void {
  $("journeys").replaceChildren(
    ...JOURNEYS.map((journey) => {
      const node = document.createElement("button");
      node.type = "button";
      node.dataset.journey = journey.id;
      node.textContent = journey.title;
      node.addEventListener("click", () => begin(journey));
      return node;
    }),
  );
  const select = $("theme") as HTMLSelectElement;
  select.replaceChildren(
    ...THEMES.map((name) => {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name;
      option.selected = name === theme;
      return option;
    }),
  );
  select.addEventListener("change", () => {
    theme = select.value;
    paint();
  });
  $("again").addEventListener("click", () => begin(current));
  document.addEventListener("keydown", (event) => {
    if (!shortcutsOn || dialogView !== null) return;
    const inPanel = $("stage").contains(document.activeElement);
    // The plugin's keys work only while the focus is in its panel.
    if (shortcutList === PANEL_SHORTCUTS && !inPanel) return;
    const action = reader.read(event);
    if (action === null) return;
    event.preventDefault();
    act(action, event);
  });
  const wanted = JOURNEYS.find((j) => `#${j.id}` === location.hash);
  begin(wanted ?? (JOURNEYS[0] as Journey));
}

startTour();

// For measurements from outside the page.
Object.assign(window, {
  tour: { live, options, panelView, panelModel, fakeFacts, fakeHeld, fakeStatus, h, button },
});
