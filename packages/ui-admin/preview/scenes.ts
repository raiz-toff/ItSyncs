/**
 * Every component of the server's pages in every state, with invented facts. The preview page draws
 * this list and the tests read it.
 */
import { PRODUCT_NAME, REJECTION_CODES } from "@obsidockd/protocol";
import {
  confirmView,
  historyModel,
  historyView,
  shortcutsView,
  type VElement,
} from "@obsidockd/ui";
import { ago, DAY, FAKE_CLOCK, fakeHistory, HOUR, MINUTE, type Scene } from "@obsidockd/ui/testing";
import {
  ADMIN_SHORTCUTS,
  type AddDeviceFacts,
  ALERT_KINDS,
  type AlertFacts,
  APP_ALERT_KINDS,
  acceptHoldModel,
  addDeviceModel,
  addDeviceView,
  adoptVolumeModel,
  alertsModel,
  alertsView,
  bannerModel,
  bannerView,
  confirmDeviceListModel,
  confirmRestoreModel,
  DELETE_HOLD_STATES,
  type DeleteHoldFacts,
  type DeviceFacts,
  type DeviceStateFacts,
  decisionsModel,
  decisionsView,
  deleteGroupKey,
  devicesModel,
  devicesView,
  FINDING_CATEGORIES,
  FINDING_STATES,
  type FindingFacts,
  type HistoryPageFacts,
  HOLD_REASONS,
  healthModel,
  healthView,
  historyPageModel,
  historyPageView,
  pageMessageView,
  pageModel,
  pageProblemModel,
  pageView,
  refusalModel,
  removeDeviceModel,
  SETUP_PROBLEMS,
  type ServerFacts,
  setupModel,
  setupView,
  useAllModel,
  type VaultFacts,
  vaultsModel,
  vaultsView,
} from "@obsidockd/ui-admin";

export const FAKE_VAULT: VaultFacts = {
  id: "vault-1",
  name: "Family",
  files: 8312,
  bytesUsed: 1_400_000_000,
  bytesLimit: 5_000_000_000,
  historyDays: 90,
  lastChangeAt: ago(2 * MINUTE),
  closed: false,
  devices: 4,
  devicesBehind: 0,
  deletesWaiting: 0,
};

export function fakeDevice(
  state: Partial<DeviceStateFacts> = {},
  over: Partial<DeviceFacts> = {},
): DeviceFacts {
  const report: DeviceStateFacts["report"] = {
    queueLength: 0,
    blockedCount: 0,
    heldCount: 0,
    missingCount: 0,
    lastErrorCode: null,
    protocolVersion: 1,
    softwareVersion: "0.1.0",
  };
  return {
    state: {
      device: "device-1",
      vault: "vault-1",
      lag: 0,
      report,
      lastRejection: null,
      lastContactAt: ago(2 * MINUTE),
      flags: [],
      ...state,
    },
    name: "Laptop",
    kind: "laptop",
    vaultName: "Family",
    connectedAt: ago(26 * DAY),
    suspended: false,
    ...over,
  };
}

const REPORT = fakeDevice().state.report as NonNullable<DeviceStateFacts["report"]>;

export function fakeServer(over: Partial<ServerFacts> = {}): ServerFacts {
  return {
    clock: FAKE_CLOCK,
    appName: PRODUCT_NAME,
    phase: "serving",
    hold: null,
    devicesWait: false,
    vaults: [FAKE_VAULT],
    devices: [fakeDevice()],
    alerts: [],
    holds: [],
    holdWork: {},
    findings: [],
    checks: [
      { id: "disk-space", result: "ok", found: "212 GB are free." },
      { id: "last-backup", result: "not-checked", found: null },
    ],
    severalUsers: false,
    ...over,
  };
}

export function fakeHold(over: Partial<DeleteHoldFacts> = {}): DeleteHoldFacts {
  return {
    holdId: "hold-1",
    state: "pending",
    deviceId: "device-1",
    deviceName: "Laptop",
    vaultName: "Family",
    path: "Projects/Old/budget draft.md",
    askedAt: null,
    ...over,
  };
}

export function fakeFinding(over: Partial<FindingFacts> = {}): FindingFacts {
  return {
    findingId: "finding-1",
    category: "genuine-edit",
    state: "flagged",
    path: "notes/a.md",
    vaultName: "Family",
    unavailableReason: null,
    foundAt: ago(5 * HOUR),
    ...over,
  };
}

export function fakeAlert(kind: string, over: Partial<AlertFacts> = {}): AlertFacts {
  return {
    id: `alert-${kind}`,
    kind,
    vaultName: "Family",
    deviceName: "Phone",
    path: "notes/a.md",
    cause: null,
    edited: 480,
    created: 20,
    receivedAt: ago(3 * HOUR),
    ...over,
  };
}

/** Every state of a device row. */
export function deviceStates(): readonly (readonly [state: string, device: DeviceFacts])[] {
  return [
    ["up to date", fakeDevice()],
    ["a few changes behind", fakeDevice({ lag: 14, lastContactAt: ago(3 * HOUR) })],
    ["behind, not moving", fakeDevice({ lag: 20, flags: ["behind"], lastContactAt: ago(3 * DAY) })],
    [
      "behind, its changes do not arrive",
      fakeDevice({ lag: 0, flags: ["behind"], report: { ...REPORT, queueLength: 2 } }),
    ],
    [
      "away too long",
      fakeDevice({
        lag: 4210,
        flags: ["behind", "beyond-retention"],
        lastContactAt: ago(120 * DAY),
      }),
    ],
    ["waiting for the owner", fakeDevice({}, { suspended: true })],
    ["not known whether it waits", fakeDevice({}, { suspended: null })],
    ["position not known", fakeDevice({ lag: null })],
    ["never seen", fakeDevice({ lag: null, report: null, lastContactAt: null })],
    [
      "items there",
      fakeDevice({ report: { ...REPORT, blockedCount: 1, heldCount: 1, lastErrorCode: "x" } }),
    ],
    ["no name, no kind", fakeDevice({}, { name: null, kind: null })],
    [
      "connected again, the older entry",
      fakeDevice({}, { platform: "windows", connectedAgainAs: "Windows computer" }),
    ],
    ...REJECTION_CODES.map(
      (code) => [`last refusal, ${code}`, fakeDevice({ lastRejection: code })] as const,
    ),
  ];
}

/** Every reason sync is paused. */
export function pausedServers(): readonly (readonly [state: string, facts: ServerFacts])[] {
  return [
    ...HOLD_REASONS.map(
      (reason) =>
        [reason, fakeServer({ phase: "held", hold: { reason, startedAt: ago(HOUR) } })] as const,
    ),
    [
      "a reason from later",
      fakeServer({ phase: "held", hold: { reason: "later" as never, startedAt: ago(HOUR) } }),
    ],
    ["paused, reason not known", fakeServer({ phase: "held" })],
    [
      "devices wait",
      fakeServer({ devicesWait: true, devices: [fakeDevice({}, { suspended: true })] }),
    ],
    ["one vault paused", fakeServer({ vaults: [{ ...FAKE_VAULT, closed: true }] })],
  ];
}

export function findingStates(): readonly (readonly [state: string, finding: FindingFacts])[] {
  return [
    ...FINDING_CATEGORIES.flatMap((category) =>
      (["held", "flagged"] as const).map(
        (state) => [`${category}, ${state}`, fakeFinding({ category, state })] as const,
      ),
    ),
    ...FINDING_STATES.filter((s) => s === "applied" || s === "resolved").map(
      (state) => [state, fakeFinding({ state })] as const,
    ),
    ["content no longer available", fakeFinding({ unavailableReason: "content-unavailable" })],
    ["unavailable, reason from later", fakeFinding({ unavailableReason: "later" })],
  ];
}

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);

export function decisionServers(): readonly (readonly [state: string, facts: ServerFacts])[] {
  const many = range(320).map((i) =>
    fakeHold({
      holdId: `hold-${i}`,
      path: i <= 290 ? `Projects/Old/${i}.md` : `Inbox/${i}.md`,
      askedAt: ago(5 * MINUTE),
    }),
  );
  const work = (decision: "accept" | "restore"): Partial<ServerFacts> => ({
    holds: many,
    holdWork: { [deleteGroupKey(many[0] as DeleteHoldFacts)]: { decision, done: 120, total: 320 } },
  });
  return [
    ["nothing waits", fakeServer()],
    ...DELETE_HOLD_STATES.map(
      (state) => [`one delete, ${state}`, fakeServer({ holds: [fakeHold({ state })] })] as const,
    ),
    ["320 deletes wait", fakeServer({ holds: many })],
    ["320 deletes, deleting", fakeServer(work("accept"))],
    ["320 deletes, restoring", fakeServer(work("restore"))],
    [
      "names not found, device with no name",
      fakeServer({ holds: [fakeHold({ path: null, deviceName: null })] }),
    ],
    [
      "can't be decided while paused",
      fakeServer({
        phase: "held",
        hold: { reason: "restore-suspected", startedAt: ago(HOUR) },
        holds: [fakeHold()],
        findings: [fakeFinding({ state: "held" })],
      }),
    ],
    [
      "many files changed on disk",
      fakeServer({
        findings: range(3).map((i) =>
          fakeFinding({ findingId: `f-${i}`, path: `notes/${i}.md`, state: "held" }),
        ),
      }),
    ],
    ...findingStates().map(
      ([state, finding]) => [`finding, ${state}`, fakeServer({ findings: [finding] })] as const,
    ),
  ];
}

function manyHolds(): ServerFacts {
  return fakeServer({
    holds: range(320).map((i) =>
      fakeHold({ holdId: `hold-${i}`, path: `Projects/Old/${i}.md`, askedAt: ago(5 * MINUTE) }),
    ),
  });
}

/** Devices in every place of the line. */
export function fleet(): ServerFacts {
  const at = (
    device: string,
    name: string,
    kind: DeviceFacts["kind"],
    state: Partial<DeviceStateFacts> = {},
  ): DeviceFacts => fakeDevice({ device, ...state }, { name, kind });
  return fakeServer({
    devices: [
      at("d1", "Laptop", "laptop"),
      at("d2", "Phone", "phone"),
      at("d3", "Desktop in the study", "desktop"),
      at("d4", "Old phone", "phone", { lag: 4, lastContactAt: ago(2 * HOUR) }),
      at("d5", "Kitchen tablet", "tablet", {
        lag: 20,
        flags: ["behind"],
        lastContactAt: ago(3 * DAY),
      }),
      at("d6", "Attic laptop", "laptop", { lag: 320, lastContactAt: ago(9 * DAY) }),
      at("d7", "Spare", "laptop", {
        lag: 4210,
        flags: ["behind", "beyond-retention"],
        lastContactAt: ago(120 * DAY),
      }),
      at("d8", "New phone", "phone", { lag: null, report: null, lastContactAt: null }),
    ],
  });
}

export function historyPages(): readonly (readonly [state: string, facts: HistoryPageFacts])[] {
  const files = range(5000).map((i) => ({
    id: `file-${i}`,
    path: i % 2 === 0 ? `notes/reading/${i}.md` : `Projects/House/${i}.md`,
    deleted: i % 9 === 0,
    changedAt: ago(i * HOUR),
  }));
  const base: HistoryPageFacts = {
    clock: FAKE_CLOCK,
    find: "",
    files,
    chosen: null,
    history: null,
  };
  return [
    ["5,000 files", base],
    ["files on their way", { ...base, files: null }],
    ["no file", { ...base, files: [] }],
    ["no match", { ...base, files: [], find: "plan" }],
    ["versions on their way", { ...base, files: files.slice(0, 5), chosen: "file-2" }],
    ["a file", { ...base, files: files.slice(0, 5), chosen: "file-2", history: fakeHistory() }],
  ];
}

export function vaultServers(): readonly (readonly [state: string, facts: ServerFacts])[] {
  const with1 = (vault: Partial<VaultFacts>, over: Partial<ServerFacts> = {}): ServerFacts =>
    fakeServer({ vaults: [{ ...FAKE_VAULT, ...vault }], ...over });
  return [
    ["none", fakeServer({ vaults: [] })],
    ["open", with1({})],
    ["devices behind and deletes to review", with1({ devicesBehind: 1, deletesWaiting: 320 })],
    ["full", with1({ bytesUsed: 5_000_000_000 })],
    ["one vault paused", with1({ closed: true })],
    ["sync paused", with1({}, { phase: "held" })],
    ["starting", with1({}, { phase: "starting" })],
    [
      "little known",
      with1({
        files: null,
        bytesUsed: null,
        bytesLimit: null,
        historyDays: null,
        lastChangeAt: null,
      }),
    ],
    ["no limit", with1({ bytesLimit: null })],
    ["several people have accounts", with1({}, { severalUsers: true })],
  ];
}

export function healthServers(): readonly (readonly [state: string, facts: ServerFacts])[] {
  return [
    ["nothing needs the owner", fakeServer()],
    ["no device yet", fakeServer({ devices: [] })],
    ["starting", fakeServer({ phase: "starting" })],
    [
      "everything at once",
      fakeServer({
        devicesWait: true,
        vaults: [{ ...FAKE_VAULT, bytesUsed: 5_000_000_000 }],
        devices: [fakeDevice({ lag: 20, flags: ["behind"] })],
        holds: [fakeHold()],
        findings: [fakeFinding({ state: "held" })],
        checks: [
          { id: "disk-space", result: "attention", found: "1 GB is free." },
          { id: "last-backup", result: "attention", found: "The last backup is 40 days old." },
          { id: "https", result: "stopped", found: "The certificate has expired." },
          { id: "clock", result: "not-checked", found: null },
        ],
      }),
    ],
    ["checks fine", fakeServer({ checks: [{ id: "https", result: "ok", found: null }] })],
    ...pausedServers().map(([state, facts]) => [`paused, ${state}`, facts] as const),
  ];
}

/** Not a real QR code: a stand-in pattern for the preview. */
export const FAKE_QR = range(21).map((y) =>
  range(21).map((x) => (x * 7 + y * 5 + x * y) % 3 === 0),
);

export function addDeviceStates(): readonly (readonly [state: string, facts: AddDeviceFacts])[] {
  const base: AddDeviceFacts = {
    appName: PRODUCT_NAME,
    step: "start",
    vaults: [{ id: "vault-1", name: "Family" }],
    chosenVault: "vault-1",
    code: null,
    link: null,
    qr: null,
    worksForMinutes: null,
    deviceName: null,
    progress: null,
  };
  const code: AddDeviceFacts = {
    ...base,
    step: "code",
    code: "K7M49QXT",
    link: "obsidian://example?server=https://home.example.net&code=0f3a9c51d2e84b77a6c0",
    qr: FAKE_QR,
    worksForMinutes: 10,
  };
  return [
    ["no vault", { ...base, step: "no-vault", vaults: [] }],
    ["start", base],
    ["start, two vaults", { ...base, vaults: [...base.vaults, { id: "vault-2", name: "Work" }] }],
    ["code", code],
    ["code, no QR code, time not known", { ...code, qr: null, worksForMinutes: null }],
    ["expired", { ...base, step: "expired" }],
    [
      "connected",
      { ...base, step: "connected", deviceName: "Phone", progress: { done: 2140, total: 8312 } },
    ],
    ["connected, progress not known", { ...base, step: "connected" }],
  ];
}

/** `server-core` `ActionRefusalReason`. A test compares this list with its source. */
export const REFUSALS = [
  "not-implemented",
  "server-held",
  "not-held",
  "base-required",
  "head-required",
  "content-required",
  "target-required",
  "unknown-target",
  "not-pending",
  "finding-not-open",
  "finding-unusable",
  "content-unavailable",
  "not-committed",
  "copy-path-exhausted",
  "commit-recheck-exhausted",
  "sequence-exhausted",
  "not-representable",
  "operation-id-reused",
  "job-running",
  "not-in-history",
  "undo-point-in-use",
] as const;

export const PAGE_PROBLEMS = [
  "cant-load",
  "connection-lost",
  "out-of-date",
  "signed-out",
  "not-found",
] as const;

/** What an alert of the server app says of how it came about. */
const causeOf: Readonly<Record<string, string>> = {
  "password-reset": "recovery-code",
  "authenticator-off": "settings",
  "passkey-removed": "settings",
};

export function adminScenes(): readonly Scene[] {
  const scene = (component: string, state: string, tree: VElement): Scene => ({
    component,
    state,
    tree,
  });
  const alerts = [...ALERT_KINDS, ...APP_ALERT_KINDS].map((kind) =>
    scene(
      "Alerts",
      kind,
      alertsView(
        alertsModel(fakeServer({ alerts: [fakeAlert(kind, { cause: causeOf[kind] ?? null })] })),
      ),
    ),
  );
  const bare = { vaultName: null, deviceName: null, path: null, edited: null, created: null };
  const setup = [null, ...SETUP_PROBLEMS].map((problem) =>
    scene(
      "Setup code",
      problem ?? "first look",
      setupView(
        setupModel({
          appName: PRODUCT_NAME,
          command: `docker exec ${PRODUCT_NAME.toLowerCase()} setup-code`,
          typed: problem === null ? "" : "7F2K 99QX M4TD 81ZP",
          problem,
        }),
      ),
    ),
  );
  const busy = fakeServer({ holds: [fakeHold()], devicesWait: true });
  return [
    scene(
      "Page",
      "nothing needs you",
      pageView(pageModel(fakeServer(), "health"), healthView(healthModel(fakeServer()))),
    ),
    scene(
      "Page",
      "devices wait",
      pageView(pageModel(busy, "decisions"), decisionsView(decisionsModel(busy))),
    ),
    ...healthServers().map(([state, f]) => scene("Health", state, healthView(healthModel(f)))),
    ...pausedServers().flatMap(([state, f]) => {
      const vm = bannerModel(f);
      return vm === null ? [] : [scene("Pause banner", state, bannerView(vm))];
    }),
    scene("Confirmation", "confirm the restore", confirmView(confirmRestoreModel())),
    scene(
      "Confirmation",
      "use this folder",
      confirmView(adoptVolumeModel(["This folder has 8,312 files."])),
    ),
    scene("Confirmation", "use this folder, no summary", confirmView(adoptVolumeModel([]))),
    scene("Confirmation", "confirm the device list", confirmView(confirmDeviceListModel(4))),
    scene("Devices", "none", devicesView(devicesModel(fakeServer({ devices: [] })))),
    ...deviceStates().map(([state, device]) =>
      scene("Devices", state, devicesView(devicesModel(fakeServer({ devices: [device] })))),
    ),
    scene("Confirmation", "remove a device", confirmView(removeDeviceModel(fakeDevice()))),
    scene(
      "Confirmation",
      "remove a device with changes to send",
      confirmView(removeDeviceModel(fakeDevice({ report: { ...REPORT, queueLength: 2 } }))),
    ),
    ...vaultServers().map(([state, f]) => scene("Vaults", state, vaultsView(vaultsModel(f)))),
    ...setup,
    ...addDeviceStates().map(([state, f]) =>
      scene("Add a device", state, addDeviceView(addDeviceModel(f))),
    ),
    scene("Alerts", "none", alertsView(alertsModel(fakeServer()))),
    ...alerts,
    scene(
      "Alerts",
      "every kind, names not known",
      alertsView(alertsModel(fakeServer({ alerts: ALERT_KINDS.map((k) => fakeAlert(k, bare)) }))),
    ),
    scene(
      "Alerts",
      "file changed on disk, and a kind from later",
      alertsView(
        alertsModel(
          fakeServer({
            alerts: [
              fakeAlert("plain-file-failure", { cause: "disk-changed" }),
              fakeAlert("a-kind-from-later"),
            ],
          }),
        ),
      ),
    ),
    ...decisionServers().map(([state, f]) =>
      scene("Held decisions", state, decisionsView(decisionsModel(f))),
    ),
    scene(
      "Held decisions",
      "320 deletes, 2 chosen",
      decisionsView(decisionsModel(manyHolds(), ["hold-1", "hold-3"])),
    ),
    scene(
      "Held decisions",
      "500 files changed on disk",
      decisionsView(
        decisionsModel(
          fakeServer({
            findings: range(500).map((i) =>
              fakeFinding({ findingId: `f-${i}`, path: `notes/${i}.md`, state: "held" }),
            ),
          }),
        ),
      ),
    ),
    scene(
      "Alerts",
      "five of one kind",
      alertsView(
        alertsModel(
          fakeServer({
            alerts: range(5).map((i) =>
              fakeAlert("quota", { id: `a-${i}`, receivedAt: ago(i * HOUR) }),
            ),
          }),
        ),
      ),
    ),
    scene("Health", "many devices", healthView(healthModel(fleet()))),
    scene("Devices", "many devices", devicesView(devicesModel(fleet()))),
    scene(
      "Page",
      "devices in every place",
      pageView(pageModel(fleet(), "health"), healthView(healthModel(fleet()))),
    ),
    scene("Shortcuts", "on", shortcutsView(ADMIN_SHORTCUTS, true)),
    ...historyPages().map(([state, f]) =>
      scene("History page", state, historyPageView(historyPageModel(f))),
    ),
    scene(
      "Confirmation",
      "delete the chosen files",
      confirmView(acceptHoldModel(2, "group", "accept-selected")),
    ),
    scene("Confirmation", "delete the files", confirmView(acceptHoldModel(320, "group"))),
    scene("Confirmation", "use all disk versions", confirmView(useAllModel(500))),
    scene("File history", "on the server", historyView(historyModel(fakeHistory()))),
    ...[...REFUSALS, "a-reason-from-later"].map((reason) =>
      scene("Refused action", reason, pageMessageView(refusalModel(reason))),
    ),
    ...PAGE_PROBLEMS.map((p) => scene("Page problem", p, pageMessageView(pageProblemModel(p)))),
  ];
}
