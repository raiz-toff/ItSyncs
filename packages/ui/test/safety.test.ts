/** What stands between a vault and its sync: the words of each hold, and what each dialog lets through. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BACKUP_HELP,
  earlyVersionDialog,
  type FirstSyncFacts,
  firstSyncDialog,
  firstSyncOff,
  holdStatus,
  itemKey,
  LABEL_MAX,
  nativeSettings,
  notHereModel,
  OTHER_SYNC,
  type OtherSyncVm,
  otherSyncDialog,
  otherSyncRow,
  PAUSE,
  pauseRow,
  pauseSwitchView,
  SAFETY_ACTION_KINDS,
  SAFETY_COMMANDS,
  type SyncHold,
  safetySettings,
  settingsModel,
  statusBarView,
  statusModel,
  TEST_VAULT,
  testVaultDialog,
  testVaultRow,
  toHtml,
  WHY,
  withReasons,
} from "#src/index.js";
import { fakeFacts, fakeStatus } from "#src/testing/index.js";

const HOLDS: readonly SyncHold[] = [
  { kind: "paused" },
  {
    kind: "test-vault-note",
    why: "no-note",
    note: "ITSYNCS-TEST-VAULT.md",
    line: "I am a test vault",
  },
  { kind: "test-vault-note", why: "unreadable", note: "N.md", line: "L" },
  { kind: "test-vault-note", why: "first-line", note: "N.md", line: "L" },
  { kind: "early-version", appName: "ItSyncs" },
  { kind: "other-sync", tools: ["iCloud Drive", "Syncthing", "Remotely Save"] },
  { kind: "first-sync" },
];

const synced = statusModel(fakeFacts({ status: fakeStatus("synced") }));

test("every hold is a whole status: a short label, what happened, what is kept, what to do, one button", () => {
  assert.equal(holdStatus(synced, null), synced);
  for (const hold of HOLDS) {
    const vm = holdStatus(synced, hold);
    assert.ok(vm.label.length <= LABEL_MAX, vm.label);
    assert.equal(vm.headline, vm.label);
    for (const text of [vm.line, vm.what, vm.safe, vm.todo]) {
      assert.ok(text.length > 10 && text.endsWith("."), text);
    }
    assert.notEqual(vm.label, "Synced", "a held sync never says that it is synced");
    assert.notEqual(vm.tone, "good");
    assert.equal(vm.turns, false);
    assert.equal(vm.progress, null);
    assert.equal(vm.buttons.length, 1);
    assert.equal(vm.buttons[0]?.style, "main");
    // The status bar and the settings show the same words.
    assert.match(toHtml(statusBarView(vm)), new RegExp(vm.label));
    const settings = nativeSettings(
      safetySettings(settingsModel(fakeFacts({ status: fakeStatus("synced") })), {
        status: vm,
        rows: [],
      }),
    );
    assert.equal(settings.groups[0]?.rows[0]?.name, vm.label);
  }
  const paused = holdStatus(synced, { kind: "paused" });
  assert.equal(paused.label, "Paused");
  assert.deepEqual(paused.buttons[0]?.action, { kind: "resume-sync" });
  const tools = holdStatus(synced, HOLDS[5] as SyncHold);
  assert.match(tools.what, /synced by iCloud Drive, Syncthing and Remotely Save\./);
  const note = holdStatus(synced, HOLDS[1] as SyncHold);
  assert.match(note.what, /"ITSYNCS-TEST-VAULT\.md" is not in the top folder/);
  assert.match(note.todo, /first line is "I am a test vault"\. Sync then starts again by itself/);
});

test("the pause switch is one control with two states, and the settings have the same switch", () => {
  const running = pauseSwitchView(false);
  assert.deepEqual(running.action, { kind: "pause-sync" });
  assert.equal(running.attrs["aria-pressed"], "false");
  assert.match(toHtml(running), /Pause sync/);
  const paused = pauseSwitchView(true);
  assert.deepEqual(paused.action, { kind: "resume-sync" });
  assert.equal(paused.attrs["aria-pressed"], "true");
  assert.match(toHtml(paused), /Resume/);
  assert.equal(pauseRow(false).toggle, false);
  assert.equal(pauseRow(true).toggle, true);
  assert.equal(pauseRow(true).toggleAction, "toggle-pause");
  assert.match(pauseRow(true).description, /paused on this device/);
  assert.match(pauseRow(false).more ?? "", /Nothing is lost while sync is paused/);
  assert.deepEqual(PAUSE.syncNow().button?.action, { kind: "resume-sync" });
  assert.deepEqual(
    SAFETY_COMMANDS.map((command) => command.name),
    ["Pause sync", "Resume sync"],
  );
  for (const command of SAFETY_COMMANDS) {
    assert.ok((SAFETY_ACTION_KINDS as readonly string[]).includes(command.action.kind));
  }
});

const FOUND: readonly OtherSyncVm[] = [
  { id: "folder:icloud", name: "iCloud Drive", seen: "Seen one.", risk: "Risk of a cloud folder." },
  { id: "folder:dropbox", name: "Dropbox", seen: "Seen two.", risk: "Risk of a cloud folder." },
  { id: "plugin:x", name: "Remotely Save", seen: "Seen three.", risk: "Risk of two plugins." },
];

test("another sync tool is named, its risk said once, and going on needs a tick", () => {
  const asked = otherSyncDialog(FOUND, { understood: false, accepted: false });
  assert.equal(asked.title, "Other sync tools on this vault");
  assert.equal(
    otherSyncDialog(FOUND.slice(0, 1), { understood: false, accepted: false }).title,
    "Another sync tool on this vault",
  );
  const text = JSON.stringify(asked.blocks);
  for (const each of FOUND) assert.ok(text.includes(each.name) && text.includes(each.seen));
  assert.equal(asked.blocks.filter((block) => block.kind === "problem").length, 2);
  assert.match(text, /This plugin changes nothing of the other tool/);
  const [safe, go] = asked.buttons;
  assert.equal(asked.buttons[asked.focus], safe, "the safe way has the focus");
  assert.deepEqual(safe?.action, { kind: "close" });
  assert.deepEqual(asked.dismiss, { kind: "close" }, "closing the dialog starts nothing");
  assert.equal(go?.label, OTHER_SYNC.syncAnyway);
  assert.notEqual(go?.off, null);
  const ticked = otherSyncDialog(FOUND, { understood: true, accepted: false });
  assert.equal(ticked.buttons[1]?.off, null);
  // Once answered, the same words can be read again, and nothing is asked.
  const read = otherSyncDialog(FOUND, { understood: false, accepted: true });
  assert.ok(!read.blocks.some((block) => block.kind === "toggle"));
  assert.ok(!read.buttons.some((button) => button.action.kind === "accept-other-sync"));
  assert.equal(otherSyncRow([], true), null);
  assert.match(otherSyncRow(FOUND, false)?.description ?? "", /Sync waits for your answer/);
  assert.match(
    otherSyncRow(FOUND, true)?.description ?? "",
    /iCloud Drive, Dropbox and Remotely Save\. You chose/,
  );
  assert.equal(OTHER_SYNC.notice(["Dropbox"]).secondsShown, null, "it stays until it is read");
});

const count = (files: number, bytes = files * 1_000) => ({ files, bytes });
const COMPARED: FirstSyncFacts = {
  serverName: "sync.example.org",
  vaultName: "Home",
  state: "compared",
  progress: null,
  local: count(1_204),
  server: count(852),
  onlyHere: count(364, 310_000_000),
  onlyServer: count(12, 2_000_000),
  different: count(3),
  same: count(837),
  notCompared: 0,
  staysOnServer: 0,
  staysHere: 0,
  whyNotCompared: null,
  warning: null,
  understood: false,
  otherSync: [],
  otherSyncUnderstood: false,
};

test("the first sync is shown in plain numbers, with what is done with each group", () => {
  const dialog = firstSyncDialog(COMPARED);
  const text = JSON.stringify(dialog.blocks);
  assert.match(text, /"Only on this device","364 files, 310 MB\. They are sent to the server\."/);
  assert.match(
    text,
    /"Only on the server","12 files, 2 MB\. They are downloaded to this device\."/,
  );
  assert.match(text, /"Different in both places","3 files, 3 KB\. Both versions are kept/);
  assert.match(text, /"The same in both places","837 files, 837 KB\. They are left as they are\."/);
  assert.match(text, /"To send","310 MB"\],\["To download","2 MB"/);
  assert.match(text, /Nothing is deleted, here or on the server\./);
  assert.equal(firstSyncOff(COMPARED), null);
  assert.equal(dialog.buttons[0]?.label, "Start first sync");
  assert.equal(dialog.buttons[0]?.off, null);
  assert.deepEqual(dialog.dismiss, { kind: "pair-cancel" }, "closing the dialog starts nothing");
  assert.equal(dialog.focus, 0);
  const empty = JSON.stringify(firstSyncDialog({ ...COMPARED, different: count(0) }).blocks);
  assert.match(empty, /"Different in both places","None\."/);
  const left = JSON.stringify(
    firstSyncDialog({ ...COMPARED, staysOnServer: 4, staysHere: 1, notCompared: 2 }).blocks,
  );
  assert.match(left, /4 files of the server are not downloaded here/);
  assert.match(left, /1 file here is in a folder you skip/);
  assert.match(left, /2 files are too large to read on this device/);
});

test("nothing can be started while the two sides are compared, or before a warning is ticked", () => {
  const comparing: FirstSyncFacts = {
    ...COMPARED,
    state: "comparing",
    progress: { done: 400, total: 2_056 },
  };
  const running = firstSyncDialog(comparing);
  assert.notEqual(running.buttons[0]?.off, null);
  assert.match(JSON.stringify(running.blocks), /Compared 400 of 2,056 files/);
  assert.ok(!running.buttons.some((button) => button.action.kind === "first-sync-again"));
  for (const warning of ["different-vaults", "device-empty", "server-empty"] as const) {
    const facts: FirstSyncFacts = {
      ...COMPARED,
      warning,
      onlyHere: warning === "device-empty" ? count(0) : COMPARED.onlyHere,
      same: count(2),
      different: count(0),
    };
    const dialog = firstSyncDialog(facts);
    assert.equal(dialog.buttons[0]?.off, "Tick the box above first.", warning);
    assert.equal(dialog.buttons[dialog.focus]?.label, "Not now", "the safe way has the focus");
    assert.equal(dialog.blocks.filter((block) => block.kind === "problem").length, 1);
    assert.equal(dialog.blocks.filter((block) => block.kind === "toggle").length, 1);
    assert.equal(firstSyncDialog({ ...facts, understood: true }).buttons[0]?.off, null);
  }
  const apart = JSON.stringify(
    firstSyncDialog({
      ...COMPARED,
      warning: "different-vaults",
      same: count(2),
      different: count(0),
    }),
  );
  assert.match(apart, /two different vaults\. Only 2 files here have the same path/);
  // Another sync tool is asked about in the same place, with a tick of its own.
  const beside: FirstSyncFacts = { ...COMPARED, otherSync: FOUND.slice(0, 1) };
  assert.notEqual(firstSyncDialog(beside).buttons[0]?.off, null);
  assert.equal(firstSyncDialog({ ...beside, otherSyncUnderstood: true }).buttons[0]?.off, null);
});

test("the note of a test vault: one notice with one button, and a dialog that makes no note", () => {
  const hold = HOLDS[1] as Extract<SyncHold, { kind: "test-vault-note" }>;
  const notice = TEST_VAULT.notice(hold);
  assert.equal(notice.secondsShown, null);
  assert.equal(notice.button?.label, "What to do");
  assert.deepEqual(notice.button?.action, { kind: "about-test-vault" });
  assert.match(notice.text, /Your files are untouched\./);
  const dialog = testVaultDialog(hold, "ItSyncs");
  const text = JSON.stringify(dialog);
  assert.match(text, /"Name of the note","ITSYNCS-TEST-VAULT\.md"/);
  assert.match(text, /"Its first line","I am a test vault"/);
  assert.match(text, /Sync then starts again by itself\. No restart is needed\./);
  assert.match(text, /never in the vault with your real notes/);
  assert.deepEqual(
    dialog.buttons.map((button) => button.action.kind),
    ["close", "copy-test-vault-note"],
    "no button makes the note: only the person says that a vault is a test vault",
  );
  assert.equal(testVaultRow(hold).buttons[0]?.action.kind, "about-test-vault");
});

test("the early version is said once, with a link to backups, and waits for the person's word", () => {
  const asked = earlyVersionDialog("ItSyncs", false);
  assert.equal(asked.title, "ItSyncs is an early version");
  assert.match(JSON.stringify(asked.blocks), /Make a backup of this vault before the first sync/);
  assert.match(JSON.stringify(asked.blocks), /Sync is not a backup/);
  assert.match(JSON.stringify(asked.blocks), /no end-to-end encryption/);
  assert.match(JSON.stringify(asked.blocks), /starts with https/);
  assert.match(JSON.stringify(asked.blocks), /The guide: https:\/\/github\.com\//);
  const [go, help, later] = asked.buttons;
  assert.notEqual(go?.off, null);
  assert.deepEqual(help?.action, { kind: "open-backup-help" });
  assert.deepEqual(later?.action, { kind: "close" });
  assert.notEqual(asked.buttons[asked.focus], go);
  assert.equal(earlyVersionDialog("ItSyncs", true).buttons[0]?.off, null);
  assert.match(BACKUP_HELP, /^https:\/\/help\.obsidian\.md\//);
});

test("the reason a name is not accepted stands on its item, and an item's own note stays", () => {
  const facts = fakeFacts({
    status: fakeStatus("synced"),
    exclusions: [
      { fileId: "f1", path: "notes/Re: plan.md", kind: "quarantine" },
      { fileId: "f2", path: "big.mp4", kind: "placeholder" },
    ] as never,
  });
  const group = notHereModel(facts);
  assert.ok(group !== null);
  const key = itemKey({ list: "exclusion", item: facts.exclusions[0] as never });
  const why = WHY.renameElsewhere(
    '"notes/Re: plan.md" cannot exist on Windows.',
    "notes/Re- plan.md",
  );
  const told = withReasons(group, new Map([[key, why]]));
  assert.equal(told.items[0]?.note, why);
  assert.match(why, /rename it on one of them, for example to "notes\/Re- plan\.md"/);
  assert.equal(told.items[1]?.note, null);
  assert.equal(
    told.sections.flatMap((section) => section.items).find((item) => item.key === key)?.note,
    why,
  );
  assert.equal(withReasons(group, new Map()), group);
  assert.equal(WHY.renameHere("Because.", null), "Because.");
});
