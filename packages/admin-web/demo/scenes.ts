/**
 * Every state of the page with invented facts. The facts are the ones the scenes of `ui-admin` are
 * made of. The demo lists them, and the checks go through all of them.
 */

import type { HistoryEntryFacts, HistoryFacts } from "@obsidockd/ui";
import { ago, DAY, FAKE_CLOCK, HOUR, MINUTE } from "@obsidockd/ui/testing";
import {
  ALERT_KINDS,
  type DeletedFileFacts,
  type DeviceFacts,
  type DeviceStateFacts,
  type DiskFacts,
  diskModel,
  FINDING_CATEGORIES,
  type HistoryFileFacts,
  type ServerFacts,
  type StorageFacts,
} from "@obsidockd/ui-admin";
import {
  decisionServers,
  deviceStates,
  FAKE_VAULT,
  fakeAlert,
  fakeDevice,
  fakeFinding,
  fakeHold,
  fakeServer,
  findingStates,
  fleet,
  pausedServers,
} from "@obsidockd/ui-admin/testing";
import type { Snapshot } from "#src/data/client.js";
import type {
  ActivityFacts,
  AdminFacts,
  AuthenticatorFacts,
  ConflictFacts,
  FirstStartFacts,
  PasskeysFacts,
  ResetCommandFacts,
  UpdateFacts,
} from "#src/data/facts.js";
import { HISTORY_KINDS } from "./history-kinds.js";

export const LONG_NAME =
  "Grandmother's very old but still beloved tablet from the kitchen, the one with the cracked corner";
export const LONG_PATH =
  "Projects/House renovation 2026/Quotes and invoices/Bathroom/Second floor/Tiles/quote-from-the-second-company-with-all-changes-after-the-visit-final-version-really.md";

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);

const SERVER_TEXT = `# Plan for the house

- [ ] Call the plumber about the second floor
- [x] Choose the tiles
- [ ] Pay the first invoice

Meeting on Tuesday at 10:00.
The budget is 4,200.

Notes
The old pipes stay where they are.
`;
const COPY_TEXT = `# Plan for the house

- [x] Call the plumber about the second floor
- [x] Choose the tiles
- [ ] Pay the first invoice
- [ ] Ask for a second quote

Meeting on Wednesday at 09:30.
The budget is 4,200.

Notes
The old pipes stay where they are.
`;

export function fakeConflict(over: Partial<ConflictFacts> = {}): ConflictFacts {
  return {
    id: "conflict-1",
    vaultName: "Family",
    path: "notes/plan.md",
    copyPath: "notes/plan (copy from Phone).md",
    deviceName: "Phone",
    madeAt: ago(3 * HOUR),
    text: { server: SERVER_TEXT, copy: COPY_TEXT },
    ...over,
  };
}

const act = (
  id: string,
  kind: ActivityFacts["kind"],
  by: string,
  path: string,
  ms: number,
): ActivityFacts => ({ id, kind, by, path, at: ago(ms) });

const ACTIVITY: readonly ActivityFacts[] = [
  act("1", "edit", "Phone", "notes/plan.md", 2 * MINUTE),
  act("2", "create", "Laptop", "Journal/2026-11-29.md", 18 * MINUTE),
  act("3", "merge", "Laptop", "notes/shopping.md", 40 * MINUTE),
  act("4", "move", "Desktop in the study", "Projects/House/budget.md", 3 * HOUR),
  act("5", "server-disk", "The server folder", "Attachments/house.png", 5 * HOUR),
  act("6", "delete", "Phone", "Inbox/old list.md", 7 * HOUR),
];

export const APP_OFF: AuthenticatorFacts = { on: false, since: null, proved: false };
export const APP_ON: AuthenticatorFacts = { on: true, since: ago(40 * DAY), proved: false };

const GB = 1000 ** 3;

/** A disk of 250 GB with so much free. The server stops at 12.5 GB and the page warns at 25 GB. */
export const disk = (freeGb: number): DiskFacts => ({
  free: freeGb * GB,
  total: 250 * GB,
  stopsAt: 12.5 * GB,
  warnsAt: 25 * GB,
  state: freeGb < 12.5 ? "full" : freeGb < 25 ? "low" : "ok",
});

const diskCheck = (space: DiskFacts): ServerFacts["checks"][number] => ({
  id: "disk-space",
  result: space.state === "full" ? "stopped" : space.state === "low" ? "attention" : "ok",
  found: diskModel(space).line,
});

/** The server as it is with the disk so full: the check says it too. */
function withDisk(server: ServerFacts, space: DiskFacts): ServerFacts {
  return {
    ...server,
    checks: [diskCheck(space), ...server.checks.filter((check) => check.id !== "disk-space")],
  };
}

/** Passkeys of every kind: synced, on one device, on a security key, and one of another address. */
export const SOME_PASSKEYS: PasskeysFacts = {
  here: true,
  address: "https://home.example.net",
  proved: false,
  most: 20,
  list: [
    {
      id: "1",
      name: "Password manager",
      addedAt: ago(30 * DAY),
      lastUsedAt: ago(2 * HOUR),
      synced: true,
      securityKey: false,
      address: "home.example.net",
      here: true,
    },
    {
      id: "2",
      name: "Laptop in the study",
      addedAt: ago(12 * DAY),
      lastUsedAt: null,
      synced: false,
      securityKey: false,
      address: "home.example.net",
      here: true,
    },
    {
      id: "3",
      name: "Security key on the key ring",
      addedAt: ago(5 * DAY),
      lastUsedAt: ago(4 * DAY),
      synced: false,
      securityKey: true,
      address: "home.example.net",
      here: true,
    },
    {
      id: "4",
      name: "From the old address",
      addedAt: ago(200 * DAY),
      lastUsedAt: ago(90 * DAY),
      synced: true,
      securityKey: false,
      address: "notes.old.example",
      here: false,
    },
  ],
};

/** The check for a newer version, as a server in Docker that found none a few hours ago. */
export const UPDATE_FINE: UpdateFacts = {
  current: "0.1.0",
  check: "on",
  checkedAt: ago(5 * HOUR),
  result: "current",
  latest: null,
  dismissed: false,
  runsIn: "docker",
  start: null,
  withData: false,
};
const UPDATE_NEWER: UpdateFacts = { ...UPDATE_FINE, result: "newer", latest: "0.2.0" };

export function admin(server: ServerFacts, over: Partial<AdminFacts> = {}): AdminFacts {
  return {
    server,
    deviceStateKnown: true,
    conflicts: [],
    undoPoints: [],
    activity: server.devices.length === 0 ? [] : ACTIVITY,
    backup: null,
    disk: disk(212),
    settings: {
      version: "0.1.0",
      address: "https://home.example.net",
      https: "Yes",
      historyDays: null,
      keepsEveryVersion: true,
      deletesInOneGo: null,
      deletesInOneDay: 20,
      defaultSet: null,
      update: UPDATE_FINE,
    },
    account: { codesLeft: 10, codesTotal: 10, codesSaved: true, authenticator: APP_OFF },
    ...over,
  };
}

/** What the server really checks: the disk and the secure connection. */
const CHECKS: ServerFacts["checks"] = [
  diskCheck(disk(212)),
  { id: "https", result: "ok", found: null },
];

const device = (
  id: string,
  name: string,
  kind: DeviceFacts["kind"],
  state: Partial<DeviceStateFacts> = {},
): DeviceFacts => fakeDevice({ device: id, ...state }, { name, kind });

const healthy = (): ServerFacts =>
  fakeServer({
    checks: CHECKS,
    devices: [
      device("d1", "Laptop", "laptop"),
      device("d2", "Phone", "phone", { lastContactAt: ago(20_000) }),
      device("d3", "Desktop in the study", "desktop", { lastContactAt: ago(4 * HOUR) }),
    ],
  });

const manyHolds = range(320).map((i) =>
  fakeHold({
    holdId: `hold-${i}`,
    path: i <= 290 ? `Projects/Old/${i}.md` : `Inbox/${i}.md`,
    askedAt: ago(5 * MINUTE),
  }),
);

const needs = (): ServerFacts =>
  fakeServer({
    checks: CHECKS,
    vaults: [{ ...FAKE_VAULT, devicesBehind: 1, deletesWaiting: 320 }],
    devices: fleet().devices,
    holds: [
      ...manyHolds,
      fakeHold({ holdId: "one", deviceId: "d2", deviceName: "Phone", path: "notes/shopping.md" }),
      fakeHold({ holdId: "done", state: "restored", path: "notes/kept.md", askedAt: ago(DAY) }),
    ],
    findings: [
      ...range(24).map((i) =>
        fakeFinding({ findingId: `f-${i}`, path: `Photos/2026/${i}.md`, state: "held" }),
      ),
      fakeFinding({ findingId: "m1", category: "missing", path: "notes/recipes/bread.md" }),
      fakeFinding({ findingId: "c1", category: "canonical-collision", path: "notes/Plan.md" }),
    ],
    alerts: [
      fakeAlert("disk-changes-held", { id: "a1", receivedAt: ago(2 * HOUR) }),
      fakeAlert("lineage-replaced", { id: "a2", receivedAt: ago(5 * HOUR) }),
      ...range(4).map((i) => fakeAlert("quota", { id: `q${i}`, receivedAt: ago(i * DAY) })),
    ],
  });

const thousand = (): ServerFacts =>
  fakeServer({
    checks: CHECKS,
    vaults: range(12).map((i) => ({ ...FAKE_VAULT, id: `vault-${i}`, name: `Vault ${i}` })),
    devices: range(1000).map((i) =>
      device(
        `d${i}`,
        `Device ${i}`,
        (["laptop", "phone", "tablet", "desktop"] as const)[i % 4] ?? null,
        {
          lag: i % 7 === 0 ? i : 0,
          flags: i % 50 === 0 ? ["behind"] : [],
          lastContactAt: ago(i * 13 * MINUTE),
        },
      ),
    ),
    alerts: range(1000).map((i) =>
      fakeAlert(ALERT_KINDS[i % ALERT_KINDS.length] ?? "quota", {
        id: `a${i}`,
        receivedAt: ago(i * HOUR),
      }),
    ),
    holds: range(1000).map((i) =>
      fakeHold({ holdId: `h${i}`, path: `Archive/${Math.ceil(i / 40)}/${i}.md` }),
    ),
    findings: range(1000).map((i) =>
      fakeFinding({ findingId: `f${i}`, path: `Import/${i}.md`, state: "held" }),
    ),
  });

const long = (): ServerFacts =>
  fakeServer({
    checks: CHECKS,
    vaults: [{ ...FAKE_VAULT, name: `${LONG_NAME} vault` }],
    devices: [
      fakeDevice({ device: "l1" }, { name: LONG_NAME, vaultName: `${LONG_NAME} vault` }),
      fakeDevice(
        { device: "l2", lag: 1234, flags: ["behind"], lastContactAt: ago(3 * DAY) },
        { name: LONG_NAME.replaceAll(" ", ""), kind: "tablet" },
      ),
    ],
    holds: range(3).map((i) =>
      fakeHold({ holdId: `l${i}`, deviceName: LONG_NAME, path: `${LONG_PATH}${i}` }),
    ),
    findings: [
      fakeFinding({ findingId: "l", path: LONG_PATH, state: "held" }),
      fakeFinding({ findingId: "lm", path: `${LONG_PATH}x`, category: "missing" }),
    ],
    alerts: [fakeAlert("plain-file-failure", { path: LONG_PATH, deviceName: LONG_NAME })],
  });

export interface SceneFacts {
  readonly name: string;
  readonly snapshot: Snapshot;
  /** What this server does beyond the usual, as a server with backup and export would say. */
  readonly offers?: readonly string[];
}

const READY: Omit<Snapshot, "facts"> = {
  phase: "ready",
  firstStart: null,
  offline: false,
  loadedAt: "14:02",
};
const ready = (name: string, facts: AdminFacts, over: Partial<Snapshot> = {}): SceneFacts => ({
  name,
  snapshot: { ...READY, facts, ...over },
});
const bare = (name: string, over: Partial<Snapshot>): SceneFacts => ({
  name,
  snapshot: { ...READY, facts: null, loadedAt: null, ...over },
});

const first = (over: Partial<FirstStartFacts> = {}): FirstStartFacts => ({
  command: "docker exec itsyncs setup-code",
  secure: false,
  address: "https://home.example.net",
  runsIn: "docker",
  withData: false,
  ...over,
});

/** The command for a lost password, as each way to run the server names it. */
const RESET: Readonly<Record<"docker" | "try" | "direct", ResetCommandFacts>> = {
  docker: { command: "docker exec itsyncs reset-code", runsIn: "docker", withData: false },
  try: {
    command: "node dist/try/server.mjs reset-code --port 8081",
    runsIn: "try",
    withData: true,
  },
  direct: { command: "itsyncs reset-code", runsIn: "direct", withData: false },
};

/** The command that makes a backup, as each way to run the server names it. */
const BACKUP_COMMAND: Readonly<Record<"docker" | "try" | "direct", ResetCommandFacts>> = {
  docker: { command: "docker exec itsyncs itsyncs backup", runsIn: "docker", withData: false },
  try: { command: "node dist/try/server.mjs backup --port 8081", runsIn: "try", withData: true },
  direct: { command: "itsyncs backup", runsIn: "direct", withData: false },
};

/** A scene whose server found a newer version, or stands some other way with its check. */
const updated = (name: string, update: Partial<UpdateFacts>): SceneFacts => {
  const facts = admin(healthy(), { conflicts: [] });
  return ready(name, {
    ...facts,
    settings: {
      ...facts.settings,
      update: { ...UPDATE_NEWER, ...update },
      backup: BACKUP_COMMAND[update.runsIn ?? "docker"],
    },
  });
};

const conflicts: readonly ConflictFacts[] = [
  fakeConflict(),
  fakeConflict({
    id: "conflict-2",
    path: "Attachments/house.png",
    copyPath: "Attachments/house (copy from Laptop).png",
    deviceName: "Laptop",
    madeAt: ago(2 * DAY),
    text: null,
  }),
  fakeConflict({ id: "conflict-3", text: { server: "same\n", copy: "same\n" }, madeAt: null }),
];

const undoPoint = {
  id: "undo-1",
  vaultName: "Family",
  restoredTo: ago(15 * DAY),
  madeAt: ago(2 * HOUR),
  running: null,
  left: [
    { path: "notes/new.md", why: "Created after that time, so it was kept." },
    {
      path: "notes/old.md",
      why: "Its version from that time is no longer kept, so the current version was kept.",
    },
  ],
};

/** The scene whose made-up server asks for the authenticator app's code after the password. */
export const SIGNED_OUT_WITH_APP = "signed out, authenticator on";

/** The scenes everybody looks at first. */
export const MAIN_SCENES: readonly SceneFacts[] = [
  ready("fine", admin(healthy(), { conflicts: [] })),
  ready("needs", admin(needs(), { conflicts, undoPoints: [undoPoint] })),
  ready(
    "one",
    admin(
      fakeServer({
        checks: CHECKS,
        holds: [fakeHold()],
        findings: [fakeFinding()],
        alerts: [fakeAlert("quota")],
      }),
      { conflicts: [fakeConflict()] },
    ),
  ),
  ready(
    "thousand",
    admin(thousand(), {
      conflicts: range(1000).map((i) =>
        fakeConflict({
          id: `c${i}`,
          path: `notes/${i}.md`,
          copyPath: `notes/${i} (copy from Phone).md`,
        }),
      ),
    }),
  ),
  ready(
    "long",
    admin(long(), {
      conflicts: [
        fakeConflict({
          path: LONG_PATH,
          copyPath: `${LONG_PATH} (copy).md`,
          deviceName: LONG_NAME,
        }),
      ],
    }),
  ),
  ready("empty", admin(fakeServer({ vaults: [], devices: [], checks: [] }))),
  bare("first start", { phase: "first-start", firstStart: first() }),
  bare("first start, secure", { phase: "first-start", firstStart: first({ secure: true }) }),
  bare("loading", { phase: "loading" }),
  bare("failed", { phase: "failed", offline: true }),
  bare("signed out", { phase: "signed-out", reset: RESET.docker }),
  updated("update available", {}),
  ready(
    "save codes",
    admin(healthy(), {
      account: { codesLeft: 0, codesTotal: 10, codesSaved: false, authenticator: APP_OFF },
    }),
    { phase: "save-codes" },
  ),
  ready(
    "few codes",
    admin(healthy(), {
      account: { codesLeft: 2, codesTotal: 10, codesSaved: true, authenticator: APP_OFF },
    }),
  ),
  bare(SIGNED_OUT_WITH_APP, { phase: "signed-out" }),
  ready(
    "authenticator on",
    admin(healthy(), {
      account: { codesLeft: 10, codesTotal: 10, codesSaved: true, authenticator: APP_ON },
    }),
  ),
  ready(
    "authenticator lost",
    admin(healthy(), {
      account: {
        codesLeft: 9,
        codesTotal: 10,
        codesSaved: true,
        authenticator: { ...APP_ON, proved: true },
      },
    }),
    { phase: "lost-authenticator" },
  ),
  ready(
    "passkeys",
    admin(healthy(), {
      account: {
        codesLeft: 10,
        codesTotal: 10,
        codesSaved: true,
        authenticator: APP_OFF,
        passkeys: SOME_PASSKEYS,
      },
    }),
  ),
  bare("not offered", { phase: "not-offered" }),
  ready("offline", admin(needs(), { conflicts }), { offline: true }),
  ready("starting", admin({ ...healthy(), phase: "starting" })),
  ready(
    "restoring",
    admin(healthy(), { undoPoints: [{ ...undoPoint, running: { done: 3, total: 5 }, left: [] }] }),
  ),
  ready(
    "little known",
    admin(
      fakeServer({
        checks: [],
        vaults: [
          {
            ...FAKE_VAULT,
            files: null,
            bytesUsed: null,
            bytesLimit: null,
            historyDays: null,
            lastChangeAt: null,
          },
        ],
        devices: [fakeDevice({ lag: null, report: null, lastContactAt: null }, { kind: null })],
      }),
      {
        deviceStateKnown: false,
        conflicts: null,
        undoPoints: null,
        activity: null,
        backup: null,
        disk: null,
        settings: {
          version: null,
          address: null,
          https: null,
          historyDays: null,
          keepsEveryVersion: false,
          deletesInOneGo: null,
          deletesInOneDay: null,
          defaultSet: null,
        },
      },
    ),
  ),
];

/** Every other state, from the scenes of `ui-admin`. */
export const ALL_SCENES: readonly SceneFacts[] = [
  ...MAIN_SCENES,
  updated("update, hidden", { dismissed: true }),
  updated("update, GitHub not reached", { result: "not-reached" }),
  updated("update, nobody reached", { result: "not-reached", latest: null }),
  updated("update, not checked yet", { result: null, latest: null, checkedAt: null }),
  updated("update check off", { check: "off", result: null, latest: null, checkedAt: null }),
  updated("update check off by setting", {
    check: "off-by-setting",
    result: null,
    latest: null,
    checkedAt: null,
  }),
  updated("update, in a try", {
    runsIn: "try",
    start: "node dist/try/server.mjs start --port 8081",
    withData: true,
  }),
  updated("update, started directly", { runsIn: "direct" }),
  // The server was updated, and the devices have the plugin of before.
  (() => {
    const facts = admin(needs(), { conflicts });
    return ready("plugins older than the server", {
      ...facts,
      settings: {
        ...facts.settings,
        version: "0.2.0",
        update: { ...UPDATE_FINE, current: "0.2.0" },
      },
    });
  })(),
  bare("signed out, in a try", { phase: "signed-out", reset: RESET.try }),
  bare("signed out, started directly", { phase: "signed-out", reset: RESET.direct }),
  bare("signed out, older server", { phase: "signed-out" }),
  bare("first start, in a try", {
    phase: "first-start",
    firstStart: first({
      command: "node dist/try/server.mjs setup-code",
      runsIn: "try",
      secure: true,
    }),
  }),
  bare("first start, started directly", {
    phase: "first-start",
    firstStart: first({ command: "itsyncs setup-code", runsIn: "direct", secure: true }),
  }),
  ready("disk low", admin(withDisk(healthy(), disk(19)), { disk: disk(19) })),
  ready("disk full", admin(withDisk(healthy(), disk(9.4)), { disk: disk(9.4) })),
  {
    ...ready(
      "with backup",
      admin(healthy(), { backup: { lastAt: ago(9 * HOUR), place: "backups", files: 8312 } }),
    ),
    offers: ["backup-now", "export-vault"],
  },
  {
    ...ready("backup, none made", admin(healthy(), { backup: null })),
    offers: ["backup-now", "export-vault"],
  },
  ...pausedServers().map(([state, f]) => ready(`paused: ${state}`, admin(f))),
  ready(
    "every device state",
    admin(
      fakeServer({
        devices: deviceStates().map(([state, d], i) => ({
          ...d,
          name: d.name === null ? null : state,
          state: { ...d.state, device: `s${i}` },
        })),
      }),
    ),
  ),
  ready(
    "every finding",
    admin(
      fakeServer({
        findings: findingStates().map(([state, f], i) => ({
          ...f,
          findingId: `s${i}`,
          path: `notes/${state}.md`,
        })),
      }),
    ),
  ),
  ready(
    "every alert",
    admin(fakeServer({ alerts: [...ALERT_KINDS, "later"].map((k) => fakeAlert(k)) })),
  ),
  ...decisionServers()
    .filter(([state]) => !state.startsWith("finding,"))
    .map(([state, f]) => ready(`decisions: ${state}`, admin(f))),
];

export const scene = (name: string): SceneFacts =>
  ALL_SCENES.find((s) => s.name === name) ?? (MAIN_SCENES[0] as SceneFacts);

// Deleted files and storage

const DELETED_NAMES = [
  "Inbox/old list.md",
  "notes/recipes/soup.md",
  "Projects/House/first quote.pdf",
  "Journal/2026-10-02.md",
  "Attachments/kitchen before.png",
  "notes/ideas for the garden.md",
  "Old/first draft.md",
  "Projects/House/Bathroom/tiles.md",
];
const DELETED_BY = ["Phone", "Laptop", null, "Desktop in the study"];

/** The deleted files of the demo. One of them can no longer be restored. */
export function fakeDeleted(kind: "few" | "many" | "long" | "none"): readonly DeletedFileFacts[] {
  if (kind === "none") return [];
  if (kind === "long") {
    return range(3).map((i) => ({
      id: `gone-${i}`,
      path: `${LONG_PATH}${i}`,
      base: `rev-gone-${i}`,
      deletedAt: ago(i * DAY + HOUR),
      deviceName: LONG_NAME,
      sizeBytes: 5_300_000 * i,
      restorable: i !== 3,
    }));
  }
  const few = DELETED_NAMES.map((path, i) => ({
    id: `gone-${i}`,
    path,
    base: `rev-gone-${i}`,
    deletedAt: i === 5 ? null : ago(i * 2 * DAY + 7 * HOUR),
    deviceName: DELETED_BY[i % DELETED_BY.length] ?? null,
    sizeBytes: i === 6 ? null : 2400 + i * 48_000,
    restorable: i !== 6,
  }));
  if (kind === "few") return few;
  return range(1000).map((i) => ({
    id: `gone-${i}`,
    path: i % 3 === 0 ? `Archive/${Math.ceil(i / 40)}/${i}.md` : `notes/reading/${i}.md`,
    base: `rev-gone-${i}`,
    deletedAt: ago(i * HOUR),
    deviceName: DELETED_BY[i % DELETED_BY.length] ?? null,
    sizeBytes: 900 + i * 37,
    restorable: i % 97 !== 5,
  }));
}

/** What the vaults of a scene keep, with numbers that add up. */
export function fakeStorage(facts: AdminFacts, deleted: readonly DeletedFileFacts[]): StorageFacts {
  return {
    disk: facts.disk,
    vaults: facts.server.vaults.map((vault, i) => {
      const files = vault.files ?? 0;
      const keptForFiles = vault.bytesUsed ?? 0;
      const keptForHistory = Math.round(keptForFiles * 1.6);
      const gone = i === 0 ? deleted : [];
      const keptForDeleted = gone.reduce((n, file) => n + (file.sizeBytes ?? 0), 0);
      return {
        vault: vault.id,
        files,
        fileBytes: keptForFiles,
        deletedFiles: gone.length,
        keptBytes: keptForFiles + keptForHistory + keptForDeleted,
        keptForFiles,
        keptForDeleted,
        keptForHistory,
      };
    }),
  };
}

// History

export function fakeFiles(many: boolean): readonly HistoryFileFacts[] {
  const names = [
    "notes/plan.md",
    "notes/recipes/bread.md",
    "notes/shopping.md",
    "Projects/House/budget.md",
    "Projects/House/plumber.md",
    "Journal/2026-11-28.md",
    "Attachments/house.png",
    "Old/first draft.md",
  ];
  const few = names.map((path, i) => ({
    id: `file-${i}`,
    path,
    deleted: i === 7,
    changedAt: ago(i * 5 * HOUR + 2 * MINUTE),
  }));
  if (!many) return few;
  return range(1000).map((i) => ({
    id: `file-${i}`,
    path: i % 2 === 0 ? `notes/reading/${i}.md` : `Projects/House/${i}.md`,
    deleted: i % 9 === 0,
    changedAt: ago(i * HOUR),
  }));
}

export function fakeVersions(file: HistoryFileFacts): HistoryFacts {
  const entry = (i: number, over: Partial<HistoryEntryFacts>): HistoryEntryFacts => ({
    id: `v${i}`,
    kind: "edit",
    origin: "device",
    deviceName: "Laptop",
    atMs: ago(i * 7 * HOUR + 2 * MINUTE),
    sizeBytes: 4200 - i * 130,
    fromPath: null,
    toPath: null,
    revision: `rev-${i}`,
    current: false,
    contentKept: true,
    ...over,
  });
  return {
    clock: FAKE_CLOCK,
    path: file.path,
    deleted: file.deleted,
    sizeBytes: 4200,
    entries: [
      file.deleted
        ? entry(0, { kind: "delete", revision: null, sizeBytes: null })
        : entry(0, { current: true, deviceName: "Phone" }),
      ...HISTORY_KINDS.map((kind, i) =>
        entry(i + 1, {
          kind,
          origin: kind === "server-disk" ? "server-disk" : kind === "restore" ? "web" : "device",
          ...(kind === "move" || kind === "folder-move"
            ? { fromPath: "notes/draft.md", toPath: file.path, revision: null, sizeBytes: null }
            : {}),
          ...(kind === "create" ? { contentKept: false } : {}),
        }),
      ),
    ],
    moreToLoad: false,
    restoreOff: null,
  };
}

export { FINDING_CATEGORIES };
