/**
 * Every component of the device in every state, as trees. The preview page draws this list and the
 * tests read it, so a state that is missing here is missing in both.
 */
import { BLOCKED_REASONS, JOURNAL_ENTRY_KINDS, REVISION_ORIGINS } from "@obsidockd/protocol";
import {
  activityModel,
  activityView,
  CORE_MESSAGE_CODES,
  doneNotice,
  noticeModel,
  WANTED_MESSAGE_CODES,
} from "../device/activity.js";
import {
  type ConflictFacts,
  conflictListView,
  conflictModel,
  conflictView,
  keepVersionModel,
} from "../device/conflict.js";
import {
  type DeviceFacts,
  FULL_CHECK_REASONS,
  type HostFacts,
  type ItemExtra,
  itemKey,
  PAUSE_REASONS,
  SERVER_SAYS,
} from "../device/facts.js";
import { heldDeletePromptModel } from "../device/held-delete.js";
import {
  groupView,
  needsYouModel,
  notHereModel,
  removeAllCopiesModel,
  removeCopyModel,
} from "../device/items.js";
import {
  connectionTestModel,
  connectionTestView,
  PAIRING_PROBLEMS,
  type PairingFacts,
  pairingModel,
} from "../device/pairing.js";
import { PANEL_SHORTCUTS, panelModel, panelView } from "../device/panel.js";
import { disconnectModel, settingsModel, skipFolderModel } from "../device/settings.js";
import { statusBarView, statusHeaderView, statusModel } from "../device/status.js";
import {
  HISTORY,
  historyFailedView,
  historyModel,
  historyView,
  historyWaitView,
  restoreVersionModel,
} from "../history.js";
import {
  confirmDialog,
  conflictDialog,
  heldDeleteDialog,
  itemMenu,
  nativeSettings,
  ownDialog,
  PANEL_VIEW,
  pairingDialog,
  panelMenu,
  renameDeviceDialog,
  shortcutsDialog,
  sizeLimitDialog,
  statusDialog,
  undoNotice,
} from "../native.js";
import { badgeView, button, buttonView, emptyView, progressView } from "../parts.js";
import { h, type VElement } from "../tree.js";
import {
  ago,
  DAY,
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
} from "./device-facts.js";
import { lookDialog, lookMenu, lookNotice, lookSettings, lookViewHeader } from "./look-alike.js";

export interface Scene {
  readonly component: string;
  readonly state: string;
  readonly tree: VElement;
}

/** The facts behind every status the interface can show. */
export function statusFacts(): readonly (readonly [state: string, facts: DeviceFacts])[] {
  const host = (over: Partial<HostFacts>): Partial<HostFacts> => over;
  const error = (
    nextStep: string,
    lastErrorCode: string | null,
    over: { readonly host?: Partial<HostFacts>; readonly queueLength?: number } = {},
  ): DeviceFacts =>
    fakeFacts({
      status: fakeStatus("error", { nextStep, lastErrorCode, queueLength: over.queueLength ?? 0 }),
      host: over.host ?? {},
    });
  return [
    ["not connected", fakeFacts({ connected: false, status: null })],
    ["starting", fakeFacts({ status: null })],
    ["synced", fakeFacts()],
    [
      "synced, time of the last check not known",
      fakeFacts({ host: host({ lastCheckedMs: null }) }),
    ],
    [
      "synced, files not on this device",
      fakeFacts({ exclusions: [fakeExclusion("placeholder", "video.mp4")] }),
    ],
    ["syncing", fakeFacts({ status: fakeStatus("syncing") })],
    ["syncing, changes to send", fakeFacts({ status: fakeStatus("syncing", { queueLength: 3 }) })],
    [
      "syncing, items need the user",
      fakeFacts({ status: fakeStatus("syncing", { queueLength: 1, blockedCount: 2 }) }),
    ],
    ...(["upload", "download"] as const).map(
      (direction) =>
        [
          `${direction} of a large file`,
          fakeFacts({
            status: fakeStatus("syncing", { queueLength: direction === "upload" ? 1 : 0 }),
            host: { transfer: { direction, path: "media/holiday video of 2024.mp4", percent: 62 } },
          }),
        ] as const,
    ),
    ...FULL_CHECK_REASONS.map(
      (reason) =>
        [
          `check of all files, ${reason}`,
          fakeFacts({
            status: fakeStatus("syncing"),
            host: { fullCheck: { reason, done: 2140, total: 8312 } },
          }),
        ] as const,
    ),
    [
      "check of all files, numbers not known",
      fakeFacts({
        status: fakeStatus("syncing"),
        host: { fullCheck: { reason: "unknown", done: null, total: null } },
      }),
    ],
    ["offline", fakeFacts({ status: fakeStatus("offline") })],
    ["offline, changes wait", fakeFacts({ status: fakeStatus("offline", { queueLength: 3 }) })],
    [
      "offline, items need the user",
      fakeFacts({ status: fakeStatus("offline", { queueLength: 1, missingCount: 1 }) }),
    ],
    ...(
      [
        ["no room for the plugin's data", ["store"], null, false],
        ["no room in the vault", ["vault"], 48_000_000, false],
        ["no room anywhere", ["store", "vault"], 48_000_000, false],
        ["looking for room", ["store"], null, true],
      ] as const
    ).map(
      ([name, sources, neededBytes, trying]) =>
        [
          `device full, ${name}`,
          fakeFacts({
            status: fakeStatus("syncing", { queueLength: 2 }),
            host: { diskFull: { sources, sinceMs: ago(HOUR), neededBytes, trying } },
          }),
        ] as const,
    ),
    [
      "device full since the start",
      fakeFacts({
        status: null,
        host: {
          diskFull: { sources: ["store"], sinceMs: ago(HOUR), neededBytes: null, trying: false },
        },
      }),
    ],
    ...SERVER_SAYS.map(
      (serverSays) =>
        [
          `server says ${serverSays}`,
          fakeFacts({ status: fakeStatus("offline", { queueLength: 2 }), host: { serverSays } }),
        ] as const,
    ),
    [
      "waiting for the owner",
      error("ask-owner-to-confirm-device", "device-suspended", { queueLength: 3 }),
    ],
    ["server paused, reason not known", error("wait-for-owner", "sync-unavailable")],
    ...PAUSE_REASONS.map(
      (pauseReason) =>
        [
          `server paused, ${pauseReason}`,
          error("wait-for-owner", "sync-unavailable", { host: { pauseReason } }),
        ] as const,
    ),
    ["server asks to wait", error("wait-and-retry", "request-duplicate")],
    ...(
      [
        ["resolve-blocked-items", { blockedCount: 1 }],
        ["review-held-items", { heldCount: 2 }],
        ["review-missing-items", { missingCount: 1 }],
      ] as const
    ).map(
      ([nextStep, counts]) =>
        [
          `needs you, ${nextStep}`,
          fakeFacts({ status: fakeStatus("error", { nextStep, ...counts }) }),
        ] as const,
    ),
    ["not confirmed", error("check-server", null)],
    ["update needed", error("update-app", "version-unsupported", { queueLength: 2 })],
    ["connect again", error("pair-again", "not-authorized")],
    ["another copy of this device", error("pair-again", "identity-conflict")],
    ["stopped", error("report-problem", "cold-start-violation")],
    ["unknown next step", error("a-step-from-later", "a-code-from-later")],
  ];
}

const many = (n: number): readonly number[] => Array.from({ length: n }, (_, i) => i + 1);

function extra(key: string, value: ItemExtra): Pick<HostFacts, "extras"> {
  return { extras: { [key]: value } };
}

/** The facts behind every item and group of the panel. */
export function itemFacts(): readonly (readonly [state: string, facts: DeviceFacts])[] {
  const held = fakeHeld("notes/a.md");
  const heldKey = itemKey({ list: "held", item: held });
  const gone = fakeMissing("recipes/bread.md");
  const goneKey = itemKey({ list: "missing", item: gone });
  const collision = fakeBlocked("path-collision", "Daily/N.md");
  const rejected = fakeBlocked("path-rejected", ".trash/n.md");
  const obstacle = fakeBlocked("local-obstacle", "projects/x.md");
  const keyOf = (item: typeof collision): string => itemKey({ list: "blocked", item });
  const refusedMove = {
    ...fakeBlocked("path-rejected", "notes/b:c.md"),
    fileId: gone.fileId,
    operationId: "op-1" as never,
  };
  return [
    ["nothing needs you", fakeFacts()],
    ["missing, its move not taken", fakeFacts({ missing: [gone], blocked: [refusedMove] })],
    [
      "missing, in a skipped folder now",
      fakeFacts({
        missing: [gone],
        exclusions: [{ fileId: gone.fileId, path: gone.path, kind: "excluded" }],
      }),
    ],
    ...BLOCKED_REASONS.map(
      (reason) =>
        [
          `blocked, ${reason}`,
          fakeFacts({ blocked: [fakeBlocked(reason, "Daily/N.md")] }),
        ] as const,
    ),
    [
      "blocked, path-collision, other name known",
      fakeFacts({
        blocked: [collision],
        host: extra(keyOf(collision), { collidesWith: "daily/n.md" }),
      }),
    ],
    [
      "blocked, path-rejected, folder never synced",
      fakeFacts({
        blocked: [rejected],
        host: extra(keyOf(rejected), { rejectedReason: "outside-synced-set" }),
      }),
    ],
    [
      "blocked, local-obstacle, what is in the way known",
      fakeFacts({
        blocked: [obstacle],
        host: extra(keyOf(obstacle), { inTheWay: "projects" }),
      }),
    ],
    [
      "blocked, local-obstacle at the new place",
      fakeFacts({ blocked: [fakeBlocked("local-obstacle", "a.md", "notes/b.md")] }),
    ],
    [
      "blocked, unknown reason",
      fakeFacts({ blocked: [{ ...collision, reason: "a-reason-from-later" as never }] }),
    ],
    ["old copy", fakeFacts({ held: [held] })],
    ["old copy, offline", fakeFacts({ held: [held], status: fakeStatus("offline") })],
    [
      "old copy, checking",
      fakeFacts({ held: [held], host: extra(heldKey, { choice: "working" }) }),
    ],
    [
      "old copy, not confirmed",
      fakeFacts({ held: [held], host: extra(heldKey, { choice: "not-confirmed" }) }),
    ],
    [
      "old copy, choice waits for the check",
      fakeFacts({ held: [held], host: extra(heldKey, { choice: "after-check" }) }),
    ],
    ["two old copies", fakeFacts({ held: [held, fakeHeld("notes/b.md")] })],
    ["50 old copies", fakeFacts({ held: many(50).map((i) => fakeHeld(`old/${i}.md`)) })],
    ["missing", fakeFacts({ missing: [gone] })],
    [
      "missing, downloading",
      fakeFacts({ missing: [gone], host: extra(goneKey, { choice: "working" }) }),
    ],
    [
      "missing, choice waits for the check",
      fakeFacts({ missing: [gone], host: extra(goneKey, { choice: "after-check" }) }),
    ],
    ["delete waiting", fakeFacts({ missing: [fakeMissing("Projects/old.md", "hold-1")] })],
    [
      "320 deletes waiting",
      fakeFacts({ missing: many(320).map((i) => fakeMissing(`Projects/${i}.md`, `hold-${i}`)) }),
    ],
  ];
}

/** The quiet list. */
export function exclusionFacts(): readonly (readonly [state: string, facts: DeviceFacts])[] {
  const video = fakeExclusion("placeholder", "media/video.mp4");
  const key = itemKey({ list: "exclusion", item: video });
  return [
    [
      "name not allowed",
      fakeFacts({ exclusions: [fakeExclusion("quarantine", "notes/what?.md")] }),
    ],
    ["too large", fakeFacts({ exclusions: [video] })],
    [
      "too large, size known",
      fakeFacts({ exclusions: [video], host: extra(key, { sizeBytes: 2_100_000_000 }) }),
    ],
    ["skipped folder", fakeFacts({ exclusions: [fakeExclusion("excluded", "archive/a.md")] })],
  ];
}

export function pairingFacts(): readonly (readonly [state: string, facts: PairingFacts])[] {
  const at = (step: PairingFacts["step"], over: Partial<PairingFacts> = {}): PairingFacts => ({
    ...FAKE_PAIRING,
    step,
    ...over,
  });
  const stepOf = (problem: string): PairingFacts["step"] =>
    problem === "version" || problem === "server-paused" ? 2 : 1;
  const tool = (certainty: "sure" | "maybe", understood: boolean, name: string) => ({
    otherSync: { tool: name, certainty, understood },
  });
  return [
    ["step 1", at(1)],
    ["step 1, asking the server", at(1, { busy: true })],
    ["step 2, asking the server", at(2, { busy: true })],
    ["step 1, empty", at(1, { address: "", code: "" })],
    ["step 1, connect again", at(1, { again: true })],
    ["step 1, already connected", at(1, { alreadyConnectedTo: "home.example.net" })],
    ...PAIRING_PROBLEMS.map(
      (problem) =>
        [`problem, ${problem}`, at(stepOf(problem), { problem, problemCode: problem })] as const,
    ),
    ["step 2", at(2)],
    ["step 2, names not known", at(2, { serverName: null, vaultName: null })],
    ["step 3", at(3)],
    ["step 3, counts not known", at(3, { localFiles: null, serverFiles: null })],
    ["step 3, another tool, sure", at(3, tool("sure", false, "Obsidian Sync"))],
    ["step 3, another tool, maybe", at(3, tool("maybe", false, "Syncthing"))],
    ["step 3, another tool, understood", at(3, tool("maybe", true, "Syncthing"))],
    ["step 4", at(4)],
    ["step 4, numbers not known", at(4, { progress: null })],
    ["step 5", at(5)],
    ["step 5, no second copy", at(5, { secondCopies: 0 })],
    ["step 5, second copies not known", at(5, { secondCopies: null })],
  ];
}

const ONE = "# Plan\n\nBuy bread\nCall Anna on Monday\n\n## Later\nPaint the door";
const TWO =
  "# Plan\n\nBuy bread and milk\nCall Anna on Monday\n\n## Later\nPaint the door\nFix the bike";

export function conflictFacts(): readonly (readonly [state: string, facts: ConflictFacts])[] {
  const version = (at: string, text: string | null, sizeBytes: number | null = 96) => ({
    path: at,
    text,
    sizeBytes,
  });
  const base: ConflictFacts = {
    path: "notes/plan.md",
    thisDevice: version("notes/plan (conflict from Phone, 2026-11-29 14.05).md", ONE),
    server: version("notes/plan.md", TWO),
    bothOnServer: true,
  };
  return [
    ["text", base],
    ["text, server has not confirmed both", { ...base, bothOnServer: false }],
    ["text, not known whether the server has both", { ...base, bothOnServer: null }],
    [
      "can't be compared",
      {
        ...base,
        path: "media/photo.png",
        thisDevice: version(
          "media/photo (conflict from Phone, 2026-11-29 14.05).png",
          null,
          2_400_000,
        ),
        server: version("media/photo.png", null, null),
      },
    ],
    [
      "too large",
      {
        ...base,
        thisDevice: version(
          "notes/plan (conflict from Phone, 2026-11-29 14.05).md",
          "line\n".repeat(3000),
          15_000,
        ),
      },
    ],
    [
      "now the same",
      {
        ...base,
        thisDevice: version("notes/plan (conflict from Phone, 2026-11-29 14.05).md", TWO),
      },
    ],
    ["one is gone", { ...base, thisDevice: null }],
  ];
}

function statusScenes(): Scene[] {
  return statusFacts().flatMap(([state, facts]) => {
    const vm = statusModel(facts);
    return [
      {
        component: "Status badge",
        state,
        tree: h("div", { class: "itsyncs-scene-row" }, statusBarView(vm)),
      },
      { component: "Status header", state, tree: statusHeaderView(vm) },
    ];
  });
}

function itemScenes(): Scene[] {
  const notHere = exclusionFacts().flatMap(([state, facts]): Scene[] => {
    const vm = notHereModel(facts);
    return vm === null
      ? []
      : [{ component: "Items not on this device", state, tree: groupView(vm) }];
  });
  return [
    ...itemFacts().map(([state, facts]) => ({
      component: "Items that need you",
      state,
      tree: groupView(needsYouModel(facts)),
    })),
    ...notHere,
    {
      component: "Confirmation",
      state: "remove one old copy",
      tree: lookDialog(confirmDialog(removeCopyModel("notes/a.md"))),
    },
    {
      component: "Confirmation",
      state: "remove all old copies",
      tree: lookDialog(confirmDialog(removeAllCopiesModel(50))),
    },
  ];
}

function activityScenes(): Scene[] {
  const codes = [...CORE_MESSAGE_CODES, ...WANTED_MESSAGE_CODES, "a-code-from-later"];
  const events = codes.flatMap((code, i) => {
    const event = fakeEvent(code, { atMs: ago(i * 3 * HOUR) });
    const noPath = fakeEvent(code, { id: `${code}-none`, path: null, file: null, atMs: ago(DAY) });
    return [event, noPath];
  });
  const reasons = [
    "quota",
    "copy-path-exhausted",
    "commit-recheck-exhausted",
    "sequence-exhausted",
  ];
  const special = [
    fakeEvent("held-item", { id: "nc", reason: "not-confirmed" }),
    fakeEvent("conflict-copy", {
      id: "cc",
      otherPath: "notes/plan (conflict from Phone, 2026-11-29 14.05).md",
    }),
    ...reasons.map((reason) => fakeEvent("retry-later", { id: reason, reason })),
    fakeEvent("sent", { id: "many", count: 12 }),
  ];
  const notices = events.slice(0, codes.length * 2).flatMap((event): Scene[] => {
    const vm = event.path === null ? null : noticeModel(event);
    return vm === null ? [] : [{ component: "Notice", state: event.code, tree: lookNotice(vm) }];
  });
  return [
    {
      component: "Activity record",
      state: "empty",
      tree: activityView(activityModel([], FAKE_CLOCK)),
    },
    {
      component: "Activity record",
      state: "every kind of event",
      tree: activityView(activityModel(events, FAKE_CLOCK)),
    },
    {
      component: "Activity record",
      state: "reasons and groups",
      tree: activityView(activityModel(special, FAKE_CLOCK)),
    },
    {
      component: "Activity record",
      state: "more to show",
      tree: activityView(activityModel(events, FAKE_CLOCK, 2)),
    },
    ...notices,
    {
      component: "Notice",
      state: "done after an action",
      tree: lookNotice(doneNotice("Old copy removed from this device.")),
    },
  ];
}

function historyScenes(): Scene[] {
  const all = JOURNAL_ENTRY_KINDS.map((kind, i) =>
    fakeEntry({
      id: kind,
      kind,
      atMs: ago(i * 5 * HOUR),
      current: i === 0,
      ...(kind === "move" || kind === "folder-move"
        ? { fromPath: "a.md", toPath: "notes/plan.md" }
        : {}),
    }),
  );
  const history = (state: string, over: Parameters<typeof fakeHistory>[0]): Scene => ({
    component: "File history",
    state,
    tree: historyView(historyModel(fakeHistory(over))),
  });
  return [
    history("no file chosen", { path: null, sizeBytes: null, entries: [] }),
    { component: "File history", state: "loading", tree: historyWaitView("notes/plan.md") },
    {
      component: "File history",
      state: "could not be read",
      tree: historyFailedView("notes/plan.md", HISTORY.offline),
    },
    history("no history", { entries: [] }),
    history("every kind", { entries: all, moreToLoad: true }),
    history("every origin", {
      entries: REVISION_ORIGINS.map((origin, i) =>
        fakeEntry({ id: origin, origin, deviceName: null, current: i === 0 }),
      ),
    }),
    history("moves, places not known", {
      entries: [fakeEntry({ kind: "move" }), fakeEntry({ kind: "folder-move" })],
    }),
    history("times and sizes not recorded", {
      sizeBytes: null,
      entries: [
        fakeEntry({ atMs: null, sizeBytes: null, current: true }),
        fakeEntry({ id: "2", atMs: null, sizeBytes: null, contentKept: null }),
      ],
    }),
    history("content no longer kept", {
      entries: [fakeEntry({ current: true }), fakeEntry({ id: "2", contentKept: false })],
    }),
    history("deleted, a version is kept", {
      deleted: true,
      entries: [fakeEntry({ kind: "delete", current: true }), fakeEntry({ id: "2" })],
    }),
    history("deleted, not known", {
      deleted: true,
      entries: [fakeEntry({ kind: "delete", current: true, contentKept: null })],
    }),
    history("restoring not possible now", {
      restoreOff: "Not possible while sync is paused. Nothing was changed.",
    }),
    {
      component: "Confirmation",
      state: "restore a version",
      tree: lookDialog(
        confirmDialog(restoreVersionModel("notes/plan.md", "14 Nov 2026, 09:30", "revision-1")),
      ),
    },
    {
      component: "Confirmation",
      state: "restore a version, time not recorded",
      tree: lookDialog(confirmDialog(restoreVersionModel("notes/plan.md", null, "revision-1"))),
    },
  ];
}

function settingsScenes(): Scene[] {
  const facts: (readonly [string, DeviceFacts])[] = [
    ["not connected", fakeFacts({ connected: false, status: null })],
    ["connected", fakeFacts()],
    [
      "items need you",
      fakeFacts({
        status: fakeStatus("error", { nextStep: "review-held-items", heldCount: 1 }),
        held: [fakeHeld("notes/a.md")],
      }),
    ],
    [
      "stopped",
      fakeFacts({
        status: fakeStatus("error", {
          nextStep: "update-app",
          lastErrorCode: "version-unsupported",
        }),
      }),
    ],
    [
      "phone, little known",
      fakeFacts({
        host: {
          platform: "mobile",
          serverName: null,
          vaultName: null,
          deviceName: null,
          connectedAtMs: null,
          softwareVersion: null,
          protocolVersion: null,
          sizeLimitBytes: null,
          skippedFolders: [],
        },
      }),
    ],
  ];
  return [
    ...facts.map(([state, f]) => ({
      component: "Settings",
      state,
      tree: lookSettings(nativeSettings(settingsModel(f))),
    })),
    ...[null, 0, 3].map((queueLength) => ({
      component: "Confirmation",
      state: `disconnect, ${queueLength ?? "unknown"} waiting`,
      tree: lookDialog(
        confirmDialog(
          disconnectModel(
            fakeFacts({
              status: queueLength === null ? null : fakeStatus("syncing", { queueLength }),
            }),
          ),
        ),
      ),
    })),
  ];
}

function partScenes(): Scene[] {
  const part = (component: string, state: string, tree: VElement): Scene => ({
    component,
    state,
    tree,
  });
  return [
    part(
      "Buttons",
      "every style, on and off",
      h(
        "div",
        { class: "itsyncs-actions" },
        (["main", "plain", "danger", "link"] as const).flatMap((style) => [
          buttonView(button(`A ${style} button`, { kind: "close" }, style)),
          buttonView(button(`A ${style} button, off`, { kind: "close" }, style, "Not now.")),
        ]),
      ),
    ),
    part(
      "Badges",
      "every tone",
      h(
        "div",
        { class: "itsyncs-actions" },
        badgeView({ tone: "good", icon: "circle-check", word: "Up to date" }),
        badgeView({ tone: "busy", icon: "refresh-cw", word: "Syncing" }),
        badgeView({ tone: "quiet", icon: "cloud-off", word: "Offline" }),
        badgeView({ tone: "attention", icon: "triangle-alert", word: "Needs attention" }),
        badgeView({ tone: "stopped", icon: "octagon-x", word: "Stopped" }),
        badgeView({ tone: "info", icon: "files", word: "Conflict" }),
      ),
    ),
    part("Progress", "total known", progressView({ words: "2,140 of 8,312 files", percent: 26 })),
    part(
      "Progress",
      "total not known",
      progressView({ words: "2,140 files so far", percent: null }),
    ),
    part(
      "Empty state",
      "with a button",
      emptyView({
        text: "This vault is not connected to a server yet.",
        button: button("Connect to a server", { kind: "connect" }, "main"),
      }),
    ),
  ];
}

function nativeScenes(): Scene[] {
  const item = needsYouModel(
    fakeFacts({ held: [fakeHeld("notes/a.md")], status: fakeStatus("offline") }),
  ).items[0];
  const [conflict] = conflictFacts();
  return [
    { component: "Menu", state: "of the panel", tree: lookMenu(panelMenu()) },
    ...(item === undefined
      ? []
      : [{ component: "Menu", state: "of an item", tree: lookMenu(itemMenu(item)) }]),
    {
      component: "View header",
      state: "of the panel",
      tree: lookViewHeader(PANEL_VIEW.title, PANEL_VIEW.actions),
    },
    ...statusFacts().map(([state, facts]) => ({
      component: "About this status",
      state,
      tree: lookDialog(statusDialog(statusModel(facts))),
    })),
    {
      component: "Dialog",
      state: "shortcuts",
      tree: lookDialog(shortcutsDialog(PANEL_SHORTCUTS, true)),
    },
    ...(conflict === undefined
      ? []
      : [
          {
            component: "Dialog",
            state: "conflict",
            tree: lookDialog(conflictDialog(conflictModel(conflict[1]))),
          },
          {
            component: "Dialog",
            state: "conflict, both on the server",
            tree: lookDialog(
              conflictDialog(conflictModel({ ...conflict[1], bothOnServer: true, whyNot: null })),
            ),
          },
          {
            component: "Dialog",
            state: "conflict, a copy another device made",
            tree: lookDialog(
              conflictDialog(
                conflictModel({ ...conflict[1], bothOnServer: true, copyMadeHere: false }),
              ),
            ),
          },
        ]),
    ...([true, false] as const).map((fromServer) => ({
      component: "Dialog",
      state: fromServer ? "files with two versions" : "files with two versions, offline",
      tree: lookDialog(
        ownDialog(
          "conflicts",
          "Conflicts",
          conflictListView({
            fromServer,
            pairs: [
              { path: "notes/plan.md", copyPath: "notes/plan-Xb3.md", copyMadeHere: true },
              { path: LONG, copyPath: `${LONG.slice(0, -3)}-Xb4.md`, copyMadeHere: false },
            ],
          }),
        ),
      ),
    })),
    ...([true, false] as const).map((loading) => ({
      component: "Dialog",
      state: loading ? "conflicts, loading" : "conflicts, none",
      tree: lookDialog(
        ownDialog(
          "conflicts",
          "Conflicts",
          conflictListView({ fromServer: true, pairs: [], loading }),
        ),
      ),
    })),
    ...(
      [
        [
          "keep this device's version",
          keepVersionModel("copy", "notes/plan.md", "notes/plan-Xb3.md"),
        ],
        [
          "keep the server's version",
          keepVersionModel("server", "notes/plan.md", "notes/plan-Xb3.md"),
        ],
        ["skip a folder with changes not sent", skipFolderModel("work", 3)],
      ] as const
    ).map(([state, vm]) => ({
      component: "Confirmation",
      state,
      tree: lookDialog(confirmDialog(vm)),
    })),
    {
      component: "Dialog",
      state: "rename this device",
      tree: lookDialog(renameDeviceDialog("Phone", null)),
    },
    {
      component: "Dialog",
      state: "rename this device, a problem",
      tree: lookDialog(renameDeviceDialog("", "Type a name.")),
    },
    {
      component: "Dialog",
      state: "size limit, phone",
      tree: lookDialog(sizeLimitDialog(52_428_800, true, 52_428_800)),
    },
    {
      component: "Dialog",
      state: "size limit, desktop",
      tree: lookDialog(sizeLimitDialog(null, false, null)),
    },
    {
      component: "Notice",
      state: "folder skipped, with an undo",
      tree: lookNotice(
        undoNotice('"archive" is skipped on this device. Nothing was deleted.', {
          kind: "remove-folder",
          target: "archive",
        }),
      ),
    },
  ];
}

const LONG =
  "Projects/A very long folder name that goes on/And another one inside it/A file name that nobody would shorten, of some 90 characters or so.md";

/** Every screen of the device in every state it can be in (the states of the review's table). */
export function stateScenes(): readonly Scene[] {
  const { panels, sets } = screenStates();
  return [
    ...panels.map(([state, facts, events]) => ({
      component: "Screen: panel",
      state,
      tree: panelView(panelModel(facts, events)),
    })),
    ...sets.map(([state, facts]) => ({
      component: "Screen: settings",
      state,
      tree: lookSettings(nativeSettings(settingsModel(facts))),
    })),
    ...(
      [
        ["first start", []],
        ["empty", []],
        ["1 item", [fakeEvent("sent")]],
        [
          "1,000 items",
          many(1000).map((i) => fakeEvent("merged", { id: `m${i}`, atMs: ago(i * 60_000) })),
        ],
        ["long names", [fakeEvent("merged", { path: LONG })]],
        ["offline", [fakeEvent("sent")]],
        ["full disk", [fakeEvent("retry-later", { reason: "quota" })]],
      ] as const
    ).map(([state, events]) => ({
      component: "Screen: activity",
      state,
      tree: activityView(activityModel(events, FAKE_CLOCK)),
    })),
    ...(
      [
        ["1 item", "notes/plan.md", ONE],
        ["long names", LONG, ONE],
        ["1,000 items", "notes/plan.md", many(1000).join("\n")],
        ["empty", "notes/plan.md", ""],
      ] as const
    ).map(([state, at, text]) => ({
      component: "Screen: conflict",
      state,
      tree: conflictView(
        conflictModel({
          path: at,
          thisDevice: {
            path: at.replace(".md", " (conflict from Phone, 2026-11-29 14.05).md"),
            text,
            sizeBytes: 96,
          },
          server: { path: at, text: TWO, sizeBytes: 96 },
          bothOnServer: true,
          place: { at: 2, of: 3 },
        }),
      ),
    })),
  ];
}

function screenStates() {
  const loading = fakeFacts({ status: null });
  const full = fakeFacts({
    status: fakeStatus("error", {
      nextStep: "wait-and-retry",
      lastErrorCode: "retry-later",
      queueLength: 2,
    }),
  });
  const first = fakeFacts({ connected: false, status: null });
  const held = (n: number, name = (i: number) => `notes/${i}.md`): DeviceFacts =>
    fakeFacts({
      status: fakeStatus("error", { nextStep: "review-held-items", heldCount: n }),
      held: many(n).map((i) => fakeHeld(name(i))),
    });
  const offline = fakeFacts({ status: fakeStatus("offline", { queueLength: 3 }) });
  const blocked = fakeBlocked("path-collision", LONG);
  const long = fakeFacts({
    status: fakeStatus("error", { nextStep: "resolve-blocked-items", blockedCount: 1 }),
    blocked: [blocked],
    missing: [fakeMissing(LONG)],
    exclusions: [fakeExclusion("placeholder", LONG)],
    host: {
      vaultName: "A vault with quite a long name of its own",
      skippedFolders: [LONG],
      extras: {
        [itemKey({ list: "blocked", item: blocked })]: { collidesWith: LONG.toLowerCase() },
      },
    },
  });
  const panels: (readonly [string, DeviceFacts, readonly ReturnType<typeof fakeEvent>[]])[] = [
    ["first start", first, []],
    ["empty", fakeFacts(), []],
    ["loading", loading, []],
    ["offline", offline, []],
    ["full disk", full, [fakeEvent("retry-later", { reason: "quota" })]],
    ["1 item", held(1), [fakeEvent("sent")]],
    [
      "1,000 items",
      fakeFacts({
        ...held(1000),
        exclusions: many(1000).map((i) => fakeExclusion("placeholder", `v/${i}.mp4`)),
      }),
      many(1000).map((i) => fakeEvent("conflict-copy", { id: `c${i}`, atMs: ago(i * 60_000) })),
    ],
    ["long names", long, [fakeEvent("conflict-copy", { path: LONG, otherPath: LONG })]],
  ];
  const sets: (readonly [string, DeviceFacts])[] = panels.map(([state, facts]) => [state, facts]);
  return { panels, sets };
}

export function deviceScenes(): readonly Scene[] {
  const prompts = [1, 2, 320].flatMap((n): Scene[] => {
    const vm = heldDeletePromptModel(
      many(n).map((i) => fakeMissing(`Projects/${i}.md`, `hold-${i}`)),
    );
    return vm === null
      ? []
      : [
          {
            component: "Held delete prompt",
            state: `${n} waiting`,
            tree: lookDialog(heldDeleteDialog(vm)),
          },
        ];
  });
  const test = (
    state: string,
    answers: "passed" | "failed" | "running" | "not-tried",
    rest: typeof answers,
  ): Scene => ({
    component: "Connection test",
    state,
    tree: connectionTestView(
      connectionTestModel({ answers, secure: rest, ourServer: rest, versions: rest }),
    ),
  });
  const busy = fakeFacts({
    status: fakeStatus("error", {
      nextStep: "resolve-blocked-items",
      blockedCount: 1,
      heldCount: 1,
      missingCount: 1,
    }),
    blocked: [fakeBlocked("path-collision", "Daily/N.md")],
    held: [fakeHeld("notes/a.md")],
    missing: [fakeMissing("recipes/bread.md")],
    exclusions: [fakeExclusion("placeholder", "media/video.mp4")],
  });
  return [
    ...statusScenes(),
    {
      component: "Side panel",
      state: "not connected",
      tree: panelView(panelModel(fakeFacts({ connected: false, status: null }), [])),
    },
    { component: "Side panel", state: "synced", tree: panelView(panelModel(fakeFacts(), [])) },
    {
      component: "Side panel",
      state: "a sync has just ended",
      tree: panelView(panelModel(fakeFacts(), [], { moves: true, taps: false })),
    },
    {
      component: "Side panel",
      state: "with items and activity",
      tree: panelView(panelModel(busy, [fakeEvent("merged"), fakeEvent("blocked-item")])),
    },
    ...nativeScenes(),
    ...stateScenes(),
    ...itemScenes(),
    ...conflictFacts().map(([state, facts]) => ({
      component: "Conflict view",
      state,
      tree: conflictView(conflictModel(facts)),
    })),
    ...prompts,
    ...historyScenes(),
    ...activityScenes(),
    ...settingsScenes(),
    ...pairingFacts().map(([state, facts]) => ({
      component: "Connect",
      state,
      tree: lookDialog(pairingDialog(pairingModel(facts))),
    })),
    test("not tried", "not-tried", "not-tried"),
    test("running", "running", "not-tried"),
    test("all work", "passed", "passed"),
    test("no answer", "failed", "not-tried"),
    test("the rest fails", "passed", "failed"),
    ...partScenes(),
  ];
}
