/** The view models of the server's pages: what each state says, and what it never says. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { REJECTION_CODES } from "@obsidockd/protocol";
import {
  ACTIONS_WHILE_HELD,
  ADMIN_ACTION_KINDS,
  ALERT_KINDS,
  acceptHoldModel,
  addDeviceModel,
  adoptVolumeModel,
  alertsModel,
  bannerModel,
  DELETE_HOLD_STATES,
  DEVICE_STATES,
  decisionsModel,
  deleteGroupKey,
  deviceStateKind,
  devicesModel,
  FakeServerSource,
  FINDING_CATEGORIES,
  FINDING_STATES,
  HOLD_REASONS,
  healthModel,
  mooringModel,
  OWNER_ACTIONS,
  pageModel,
  pageProblemModel,
  refusalModel,
  removeDeviceModel,
  SETUP_PROBLEMS,
  setupModel,
  vaultsModel,
} from "@obsidockd/ui-admin";
import {
  addDeviceStates,
  decisionServers,
  deviceStates,
  fakeAlert,
  fakeDevice,
  fakeFinding,
  fakeHold,
  fakeServer,
  healthServers,
  PAGE_PROBLEMS,
  pausedServers,
  REFUSALS,
  vaultServers,
} from "../preview/scenes.js";

const says = (parts: {
  readonly what: string;
  readonly safe: string;
  readonly todo: string;
}): void => {
  for (const part of [parts.what, parts.safe, parts.todo]) {
    assert.match(part, /^["A-Z0-9].*\.$/s, `a whole sentence: ${part}`);
  }
};

// Devices

test("every device state says all three, and the scenes show each state", () => {
  const shown = new Set<string>();
  for (const [, device] of deviceStates()) {
    const [row] = devicesModel(fakeServer({ devices: [device] })).rows;
    assert.ok(row !== undefined);
    says(row);
    shown.add(row.kind);
  }
  assert.deepEqual(
    DEVICE_STATES.filter((s) => !shown.has(s)),
    [],
  );
});

test("a device is up to date only with a lag of 0, a contact and no flag", () => {
  for (const [state, device] of deviceStates()) {
    const { lag, lastContactAt, flags } = device.state;
    const expected =
      lag === 0 &&
      lastContactAt !== null &&
      flags.length === 0 &&
      device.suspended !== true &&
      (device.connectedAgainAs ?? null) === null;
    assert.equal(deviceStateKind(device) === "up-to-date", expected, state);
  }
});

test("a flag gives no number of days: the view does not carry one", () => {
  const [row] = devicesModel(
    fakeServer({ devices: [fakeDevice({ lag: 20, flags: ["behind"] })] }),
  ).rows;
  assert.match(row?.what ?? "", /20 changes behind .* 24 hours or more/);
  assert.doesNotMatch(row?.what ?? "", /days/);
});

test("the last refusal is told as past, for every code, and never changes the state", () => {
  for (const code of REJECTION_CODES) {
    const [row] = devicesModel(fakeServer({ devices: [fakeDevice({ lastRejection: code })] })).rows;
    assert.equal(row?.kind, "up-to-date", code);
    if (code === "request-duplicate") assert.deepEqual(row?.notes, []);
    else assert.match(row?.notes[0] ?? "", /^Last refusal: .*\.$/, code);
  }
});

test("what a device has not reported is not known, never zero", () => {
  const [row] = devicesModel(
    fakeServer({ devices: [fakeDevice({ lag: null, report: null, lastContactAt: null })] }),
  ).rows;
  assert.deepEqual(
    [row?.behind, row?.waiting, row?.attention, row?.version, row?.lastSeen],
    ["Not known", "Not known", "Not known", "Not known", null],
  );
});

test("removing a device promises no remote delete and names unsent changes", () => {
  const body = removeDeviceModel(
    fakeDevice({ report: { ...fakeDevice().state.report, queueLength: 2 } as never }),
  ).body.join(" ");
  assert.match(body, /Its files stay on that device/);
  assert.match(body, /2 changes to send/);
});

// Banner, health

test("every pause has a banner that says all three, and only what can end it is offered", () => {
  for (const [state, facts] of pausedServers()) {
    const vm = bannerModel(facts);
    assert.ok(vm !== null, state);
    says(vm);
  }
  assert.equal(bannerModel(fakeServer()), null);
});

test("a hold comes before waiting devices, and those before one vault", () => {
  const vaults = vaultServers().find(([s]) => s === "one vault paused")?.[1].vaults ?? [];
  const all = fakeServer({
    phase: "held",
    hold: { reason: "wrong-volume", startedAt: 0 },
    devicesWait: true,
    vaults,
  });
  assert.match(bannerModel(all)?.title ?? "", /storage folder/);
  assert.match(
    bannerModel({ ...all, phase: "serving", hold: null })?.title ?? "",
    /Devices are waiting/,
  );
});

test("the overview never says that all is in sync: it can't know what devices hold", () => {
  for (const [state, facts] of healthServers()) {
    const vm = healthModel(facts);
    assert.doesNotMatch(`${vm.sentence} ${vm.lead}`, /in sync|synced/i, state);
    if (vm.needs.length > 0) assert.notEqual(vm.sentence, "Nothing needs attention.", state);
  }
});

test("a check nobody made is shown as not checked", () => {
  const vm = healthModel(
    fakeServer({ checks: [{ id: "last-backup", result: "not-checked", found: null }] }),
  );
  assert.equal(vm.rows[1]?.badge.word, "Not checked");
  assert.equal(healthModel(fakeServer({ phase: "starting" })).rows[0]?.badge.word, "Not checked");
});

test("the menu counts what waits for a decision", () => {
  const vm = pageModel(
    fakeServer({ holds: [fakeHold()], findings: [fakeFinding({ state: "held" })] }),
    "health",
  );
  assert.equal(vm.menu.find((m) => m.name === "decisions")?.waiting, "2 waiting");
  assert.match(vm.footer, /not affiliated with Obsidian/);
});

test("using another folder as storage keeps by default", () => {
  const vm = adoptVolumeModel([]);
  assert.equal(vm.safe.label, "Not now");
  assert.match(vm.body.join(" "), /The server gave no summary/);
});

// Alerts

test("every alert says all three, with names known or not, and a later kind is still shown", () => {
  const bare = { vaultName: null, deviceName: null, path: null, edited: null, created: null };
  for (const kind of [...ALERT_KINDS, "later"]) {
    for (const over of [{}, bare]) {
      const [row] = alertsModel(fakeServer({ alerts: [fakeAlert(kind, over)] })).rows;
      assert.ok(row !== undefined);
      says(row);
      assert.doesNotMatch(row.what, /null|undefined/);
      assert.equal(row.details.rows[0]?.[1], kind);
    }
  }
});

test("a reset of the admin password says when and how, that devices synced on, and what to do", () => {
  for (const [cause, how] of [
    ["recovery-code", /with a recovery code/],
    ["server-code", /with a code from the server/],
    ["passkey", /after a sign-in with a passkey, without the old one/],
    [null, /without the old one/],
  ] as const) {
    const alert = fakeAlert("password-reset", { cause });
    const [row] = alertsModel(fakeServer({ alerts: [alert] })).rows;
    assert.ok(row !== undefined);
    says(row);
    assert.equal(row.title, "The admin password was reset");
    assert.match(row.line, /^It was reset on \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}\.$/);
    assert.match(row.what, how);
    assert.match(row.safe, /Every browser was signed out\. Devices kept syncing/);
    assert.match(row.todo, /If not, change the password and make new recovery codes/);
    assert.doesNotMatch(`${row.what} ${row.todo}`, /null|undefined|TOTP/);
    assert.deepEqual(row.details.rows[0], ["Alert code", "password-reset"]);
  }
});

test("a change of the authenticator app says when, what it means for signing in, and what to do", () => {
  const cases = [
    [
      "authenticator-on",
      null,
      /^The authenticator app was turned on$/,
      /asks for its 6-digit code/,
    ],
    [
      "authenticator-replaced",
      null,
      /^Another authenticator app was set up$/,
      /earlier app no longer/,
    ],
    [
      "authenticator-off",
      "settings",
      /turned off$/,
      /turned off under Settings\. Signing in needs/,
    ],
    ["authenticator-off", "server-code", /turned off$/, /reset with a code from the server/],
    [
      "authenticator-off",
      null,
      /turned off$/,
      /was turned off\. Signing in needs the password alone/,
    ],
  ] as const;
  for (const [kind, cause, title, what] of cases) {
    const [row] = alertsModel(fakeServer({ alerts: [fakeAlert(kind, { cause })] })).rows;
    assert.ok(row !== undefined);
    says(row);
    assert.match(row.title, title);
    assert.match(row.line, /\d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}\.$/);
    assert.match(row.what, what);
    assert.match(row.safe, /^Devices kept syncing/);
    assert.match(row.todo, /^If this was you, there is nothing to do\. .*If not, /);
    assert.doesNotMatch(
      `${row.title} ${row.line} ${row.what} ${row.safe} ${row.todo}`,
      /null|undefined|TOTP|2FA|token|session/i,
    );
    assert.deepEqual(row.details.rows[0], ["Alert code", kind]);
  }
});

test("a change of the passkeys says when, what it means for signing in, and what to do", () => {
  const cases = [
    [
      "passkey-added",
      null,
      /^A passkey was added$/,
      /signs in with it alone, without the password/,
    ],
    ["passkey-removed", "settings", /^A passkey was removed$/, /removed under Settings/],
    [
      "passkey-removed",
      "server-code",
      /^Every passkey was removed$/,
      /reset with a code from the server\. None of them signs in/,
    ],
    ["passkey-removed", null, /^A passkey was removed$/, /was removed\. It no longer signs in/],
    [
      "passkey-refused",
      null,
      /^A passkey was refused, because it may have been copied$/,
      /a second copy of the passkey is in use, so the server refused it/,
    ],
  ] as const;
  for (const [kind, cause, title, what] of cases) {
    const [row] = alertsModel(fakeServer({ alerts: [fakeAlert(kind, { cause })] })).rows;
    assert.ok(row !== undefined);
    says(row);
    assert.match(row.title, title);
    assert.match(row.line, /\d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}\.$/);
    assert.match(row.what, what);
    assert.match(row.safe, /Devices kept syncing, and no note, history or paired device/);
    assert.match(row.todo, /^If (this was you|you put this passkey back).* If not, /);
    assert.doesNotMatch(
      `${row.title} ${row.line} ${row.what} ${row.safe} ${row.todo}`,
      /null|undefined|WebAuthn|FIDO|credential|counter|token|session/i,
    );
    assert.deepEqual(row.details.rows[0], ["Alert code", kind]);
  }
});

test("alerts are newest first", () => {
  const rows = alertsModel(
    fakeServer({
      alerts: [
        fakeAlert("quota", { id: "old", receivedAt: 1 }),
        fakeAlert("quota", { id: "new", receivedAt: 2 }),
      ],
    }),
  ).rows;
  assert.deepEqual(
    rows.map((r) => r.id),
    ["new", "old"],
  );
});

// Decisions

test("every decision says all three", () => {
  for (const [, facts] of decisionServers()) {
    const vm = decisionsModel(facts);
    for (const item of [...vm.waiting, ...vm.decided, ...vm.heldFindings, ...vm.findings]) {
      says(item);
    }
  }
});

test("holds are grouped by device, vault and state; a time is shown only when one is known", () => {
  const holds = [
    fakeHold({ holdId: "1" }),
    fakeHold({ holdId: "2", path: "Inbox/a.md" }),
    fakeHold({ holdId: "3", deviceId: "device-2", deviceName: "Phone" }),
    fakeHold({ holdId: "4", state: "restored" }),
  ];
  const vm = decisionsModel(fakeServer({ holds }));
  assert.deepEqual(
    vm.waiting.map((g) => g.title),
    ["Laptop asked to delete 2 files", "Phone asked to delete 1 file"],
  );
  assert.deepEqual(vm.waiting[0]?.folders, ["Projects/Old (1 file)", "Inbox (1 file)"]);
  assert.equal(vm.waiting[0]?.time, null);
  assert.equal(vm.decided.length, 1);
});

test("a pending delete: restoring is the main button, deleting asks first, waiting is allowed", () => {
  const [group] = decisionsModel(fakeServer({ holds: [fakeHold()] })).waiting;
  assert.deepEqual(
    group?.buttons.map((b) => [b.style, b.action.kind]),
    [
      ["main", "restore-hold"],
      ["danger", "ask-accept-hold"],
      ["plain", "decide-later"],
    ],
  );
  const confirm = acceptHoldModel(320, "x");
  assert.equal(confirm.safe.label, "Keep the files");
  assert.doesNotMatch(confirm.body.join(" "), /all devices|every device/, "not known yet");
});

test("SP-310: nothing is decided while sync is paused, and the buttons say why", () => {
  for (const phase of ["held", "starting"] as const) {
    const [group] = decisionsModel(fakeServer({ phase, holds: [fakeHold()] })).waiting;
    assert.match(group?.buttons[0]?.off ?? "", /Nothing was changed/);
  }
});

test("progress of a decision shows real numbers, and the buttons wait", () => {
  const hold = fakeHold();
  const [group] = decisionsModel(
    fakeServer({
      holds: [hold],
      holdWork: { [deleteGroupKey(hold)]: { decision: "accept", done: 1, total: 4 } },
    }),
  ).waiting;
  assert.deepEqual(group?.progress, { words: "Deleting 1 of 4", percent: 25 });
  assert.notEqual(group?.buttons[1]?.off, null);
});

test("FR-139: a disk version that can't be used says why", () => {
  const use = (over: Parameters<typeof fakeFinding>[0]): string | null | undefined => {
    const vm = decisionsModel(fakeServer({ findings: [fakeFinding(over)] }));
    return [...vm.heldFindings, ...vm.findings][0]?.buttons[0]?.off;
  };
  assert.equal(use({}), null);
  assert.match(use({ category: "missing" }) ?? "", /file is missing/);
  assert.match(use({ category: "unreadable" }) ?? "", /can't be read/);
  assert.match(use({ category: "symlink" }) ?? "", /a link/);
  assert.match(use({ category: "canonical-collision" }) ?? "", /same name/);
  assert.match(use({ unavailableReason: "content-unavailable" }) ?? "", /no longer available/);
  assert.match(use({ unavailableReason: "later" }) ?? "", /does not know/);
});

test("a missing file offers restore and delete (constitution, checking the disk)", () => {
  const vm = decisionsModel(fakeServer({ findings: [fakeFinding({ category: "missing" })] }));
  assert.deepEqual(
    vm.findings[0]?.buttons.map((b) => b.label),
    ["Use the server folder version", "Restore from history", "Delete"],
  );
});

// Vaults, setup, adding a device

test("every vault state says all three, and an admin's reach is said when several have accounts", () => {
  for (const [, facts] of vaultServers()) vaultsModel(facts).vaults.forEach(says);
  assert.equal(vaultsModel(fakeServer()).note, null);
  assert.match(vaultsModel(fakeServer({ severalUsers: true })).note ?? "", /can read the notes/);
});

test("setup problems say that nothing was changed and what to do", () => {
  for (const problem of SETUP_PROBLEMS) {
    const vm = setupModel({ appName: "A", command: "c", typed: "x", problem });
    assert.match(vm.problem ?? vm.field?.problem ?? "", /Nothing was changed\. \w/, problem);
  }
});

test("a pairing code is shown only while it works", () => {
  for (const [state, facts] of addDeviceStates()) {
    const vm = addDeviceModel({ ...facts, code: "K7M49QXT", link: "obsidian://x" });
    assert.equal(vm.code !== null, facts.step === "code", state);
    assert.equal(vm.link !== null, facts.step === "code", state);
  }
});

// Messages

test("every refusal and page problem says all three", () => {
  for (const reason of [...REFUSALS, "later"]) says(refusalModel(reason));
  for (const problem of PAGE_PROBLEMS) says(pageProblemModel(problem));
  assert.match(refusalModel("later").what, /does not know/);
  assert.match(pageProblemModel("connection-lost").safe, /not known whether/);
});

// Fake source

test("the fake source refuses as the core does while sync is paused", () => {
  const source = new FakeServerSource(
    fakeServer({
      phase: "held",
      hold: { reason: "restore-suspected", startedAt: 0 },
      holds: [fakeHold()],
    }),
  );
  assert.deepEqual(source.act({ kind: "accept-hold", target: "hold-1" }), {
    kind: "refused",
    reason: "server-held",
  });
  assert.deepEqual(source.act({ kind: "adopt-volume" }), { kind: "refused", reason: "not-held" });
  assert.deepEqual(source.act({ kind: "confirm-restore" }), { kind: "done" });
  assert.equal(source.facts().devicesWait, true);
  assert.deepEqual(source.act({ kind: "confirm-device-list" }), { kind: "done" });
  assert.equal(source.facts().devicesWait, false);
});

test("the fake source decides one hold or a group once", () => {
  let calls = 0;
  const holds = [fakeHold({ holdId: "1" }), fakeHold({ holdId: "2" })];
  const source = new FakeServerSource(fakeServer({ holds }));
  source.subscribe(() => {
    calls += 1;
  });
  source.act({ kind: "restore-hold", target: "1" });
  source.act({ kind: "accept-hold", target: deleteGroupKey(fakeHold()) });
  assert.deepEqual(
    source.facts().holds.map((x) => x.state),
    ["restored", "accepted"],
  );
  assert.deepEqual(source.act({ kind: "accept-hold", target: "1" }), {
    kind: "refused",
    reason: "not-pending",
  });
  assert.equal(calls, 2);
});

// Agreement with the server core, read as text: no import (constitution XII)

const CORE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../server-core/src");
const source = (name: string): string => readFileSync(path.join(CORE, name), "utf8");
const strings = (text: string): string[] =>
  [...text.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/"([a-z-]+)"/g)].map((m) => m[1] as string);
const union = (file: string, name: string): string[] =>
  strings(
    new RegExp(`type ${name} =([^;]*);`).exec(source(file).replace(/\/\*[\s\S]*?\*\//g, ""))?.[1] ??
      "",
  );
const agree = (ours: readonly string[], core: readonly string[]): void => {
  assert.ok(core.length > 0);
  assert.deepEqual([...ours].sort(), [...core].sort());
};

test("the lists are the server core's", () => {
  agree(HOLD_REASONS, union("ports/entities-device.ts", "SyncHoldReason"));
  agree(DELETE_HOLD_STATES, union("ports/entities-device.ts", "DeleteHoldState"));
  agree(["behind", "beyond-retention"], union("ports/entities-device.ts", "DeviceFlag"));
  agree(FINDING_CATEGORIES, union("ports/entities-jobs.ts", "DiskFindingCategory"));
  agree(FINDING_STATES, union("ports/entities-jobs.ts", "DiskFindingState"));
  agree(REFUSALS, [...union("effects.ts", "ActionRefusalReason"), "not-implemented"]);
  const alerts = /type OwnerAlert =([\s\S]*?)\n\n/.exec(source("ports/index.ts"))?.[1] ?? "";
  agree(
    ALERT_KINDS,
    [...alerts.matchAll(/kind: "([a-z-]+)"/g)].map((m) => m[1] as string),
  );
  const actions = /OWNER_ACTION_KINDS = \[([^\]]*)\]/.exec(source("machine.ts"))?.[1] ?? "";
  agree(OWNER_ACTIONS, strings(actions));
  const held = /HELD_OWNER_ACTIONS[^=]*= \[([^\]]*)\]/.exec(source("sync-hold.ts"))?.[1] ?? "";
  agree(ACTIONS_WHILE_HELD, strings(held));
  assert.ok(OWNER_ACTIONS.every((kind) => ADMIN_ACTION_KINDS.includes(kind)));
});

test("what a device row reads is in the core's device view", () => {
  const view = /interface DeviceState \{([\s\S]*?)\n\}/.exec(source("ports/index.ts"))?.[1] ?? "";
  for (const name of Object.keys(fakeDevice().state)) {
    assert.match(view, new RegExp(`readonly ${name}:`), name);
  }
});

test("a paired device that never synced says so, with what it is, its plugin and when it joined", () => {
  const device = fakeDevice(
    { lag: null, report: null, lastContactAt: null },
    { name: "Windows computer 2", platform: "windows", pluginVersion: "0.4.2" },
  );
  const facts = fakeServer({ devices: [device] });
  const [row] = devicesModel(facts).rows;
  assert.equal(row?.kind, "never-seen");
  assert.equal(row?.badge.word, "Connected, has not synced yet");
  assert.equal(row?.platform, "Windows");
  assert.equal(row?.version, "0.4.2", "the version it paired with, before any report");
  assert.notEqual(row?.connected, null);
  assert.equal(row?.lastSeen, null);
  assert.equal(
    mooringModel(facts)?.elsewhere,
    'Connected, has not synced yet: "Windows computer 2".',
  );
});

test("the older entry of a device connected again is marked, and stands nowhere on the line", () => {
  const older = fakeDevice({}, { name: "Windows computer", connectedAgainAs: "Windows computer" });
  const newer = fakeDevice({ device: "device-2" }, { name: "Windows computer" });
  const facts = fakeServer({ devices: [older, newer] });
  const rows = devicesModel(facts).rows;
  assert.deepEqual(
    rows.map((r) => [r.id, r.kind]),
    [
      ["device-1", "connected-again"],
      ["device-2", "up-to-date"],
    ],
  );
  assert.match(rows[0]?.what ?? "", /connected again, as "Windows computer"/);
  assert.equal(rows[0]?.badge.word, "Connected again");
  const line = mooringModel(facts);
  assert.equal(line?.summary, "Up to date: 1.");
  assert.match(line?.elsewhere ?? "", /1 older entry of a device that was connected again/);
});
