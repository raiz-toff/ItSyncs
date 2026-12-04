/** The device's view models: what each state says, and what it never says. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BLOCKED_REASONS } from "@obsidockd/protocol";
import {
  ACTIVITY_MAX,
  activityModel,
  CORE_MESSAGE_CODES,
  conflictListView,
  conflictModel,
  connectionTestModel,
  coreChoice,
  coreChoices,
  DEVICE_ACTION_KINDS,
  deviceNameProblem,
  diffLines,
  disconnectModel,
  FakeDeviceSource,
  GROUP_FROM,
  groupCode,
  heldDeletePromptModel,
  historyModel,
  itemKey,
  keepVersionModel,
  LABEL_MAX,
  NEXT_STEPS,
  needsYouModel,
  notHereModel,
  noticeModel,
  PAIRING_PROBLEMS,
  PATH_REFUSALS,
  PAUSE_REASONS,
  pairingModel,
  panelModel,
  removeCopyModel,
  renameDeviceDialog,
  restoreVersionModel,
  STATUS_KINDS,
  settingsModel,
  sizeLimitChoices,
  sizeLimitDialog,
  skipFolderModel,
  skippableFolders,
  statusBarView,
  statusModel,
  textOf,
  undoNotice,
  WANTED_MESSAGE_CODES,
  whyNoDownload,
} from "#src/index.js";
import {
  ago,
  conflictFacts,
  DAY,
  exclusionFacts,
  FAKE_CLOCK,
  FAKE_PAIRING,
  fakeBlocked,
  fakeEntry,
  fakeEvent,
  fakeFacts,
  fakeHeld,
  fakeHistory,
  fakeMissing,
  fakeStatus,
  itemFacts,
  pairingFacts,
  statusFacts,
} from "#src/testing/index.js";
import { readSource } from "./helpers.js";

const says = (parts: {
  readonly what: string;
  readonly safe: string;
  readonly todo: string;
}): void => {
  for (const part of [parts.what, parts.safe, parts.todo]) {
    assert.match(part, /^["A-Z0-9].*.$/s, `a whole sentence: ${part}`);
  }
};

// Status

test("every status says what happened, what is kept and what to do", () => {
  for (const [, facts] of statusFacts()) says(statusModel(facts));
});

test("the scenes show every kind of status", () => {
  const shown = new Set(statusFacts().map(([, facts]) => statusModel(facts).kind));
  assert.deepEqual(
    [...STATUS_KINDS].filter((kind) => !shown.has(kind)),
    [],
  );
});

test("FR-107: Synced is shown for the core's synced and for nothing else", () => {
  for (const [state, facts] of statusFacts()) {
    const vm = statusModel(facts);
    const synced = facts.connected && facts.status?.state === "synced";
    assert.equal(vm.kind === "synced", synced, state);
    assert.equal(/\bsynced\b/i.test(vm.label), synced, `${state}: ${vm.label}`);
  }
});

test("before the first report nothing is claimed", () => {
  const vm = statusModel(fakeFacts({ status: null }));
  assert.equal(vm.kind, "starting");
  assert.deepEqual(vm.extra, []);
  assert.equal(panelModel(fakeFacts({ status: null }), []).groups.length, 0);
});

test("a full device says so over everything the core said before, and what to do", () => {
  const diskFull = {
    sources: ["store"],
    sinceMs: ago(DAY),
    neededBytes: 48_000_000,
    trying: false,
  } as const;
  for (const status of [null, fakeStatus("synced"), fakeStatus("error", { nextStep: "later" })]) {
    const vm = statusModel(fakeFacts({ status, host: { diskFull } }));
    assert.equal(vm.kind, "disk-full");
    assert.equal(vm.headline, "This device is full: sync is paused");
    assert.match(vm.safe, /Nothing is lost/);
    assert.match(vm.todo, /Free at least 48 MB/);
    assert.match(vm.todo, /by itself/);
    assert.deepEqual(
      vm.buttons.map((b) => b.action.kind),
      ["sync-now", "copy-details"],
    );
  }
  const other = fakeFacts({ connected: false, status: null, host: { diskFull } });
  assert.equal(statusModel(other).kind, "not-connected");
});

test("each next step of the core has its own status, and a later one is still shown", () => {
  for (const nextStep of NEXT_STEPS) {
    const vm = statusModel(fakeFacts({ status: fakeStatus("error", { nextStep }) }));
    assert.notEqual(vm.kind, "unknown", nextStep);
    assert.ok(vm.buttons.length > 0, `${nextStep} has something to do`);
  }
  const later = statusModel(
    fakeFacts({ status: fakeStatus("error", { nextStep: "later", lastErrorCode: "later-code" }) }),
  );
  assert.equal(later.kind, "unknown");
  assert.deepEqual(later.details?.rows.map(([, value]) => value).slice(0, 3), [
    "error",
    "later-code",
    "later",
  ]);
});

test("an old last error never makes a stopped state: the next step decides", () => {
  for (const state of ["synced", "syncing", "offline"] as const) {
    const vm = statusModel(
      fakeFacts({ status: fakeStatus(state, { lastErrorCode: "not-authorized" }) }),
    );
    assert.notEqual(vm.tone, "stopped", state);
  }
});

test("one copy of two and a removed device read differently", () => {
  const at = (lastErrorCode: string): string =>
    statusModel(
      fakeFacts({ status: fakeStatus("error", { nextStep: "pair-again", lastErrorCode }) }),
    ).kind;
  assert.equal(at("identity-conflict"), "another-copy");
  assert.equal(at("not-authorized"), "connect-again");
});

test("a full check with no numbers draws no bar", () => {
  const vm = statusModel(
    fakeFacts({
      status: fakeStatus("syncing"),
      host: { fullCheck: { reason: "unknown", done: null, total: null } },
    }),
  );
  assert.equal(vm.progress?.percent, null);
  assert.equal(vm.label, "Checking all files");
});

test("closing is called safe only when the core says synced", () => {
  for (const [state, facts] of statusFacts()) {
    const vm = statusModel(facts);
    assert.equal(vm.extra.includes("You can close Obsidian."), vm.kind === "synced", state);
  }
  const waiting = statusModel(fakeFacts({ status: fakeStatus("offline", { queueLength: 2 }) }));
  assert.ok(waiting.extra.some((line) => line.includes("2 changes wait on this device")));
});

test("items that need the user are counted beside a calm label", () => {
  const vm = statusModel(
    fakeFacts({ status: fakeStatus("offline", { blockedCount: 1, heldCount: 1 }) }),
  );
  assert.equal(vm.attention, 2);
  assert.match(textOf(statusBarView(vm)), /2 items also need attention/);
});

test("files not on this device are named beside Synced", () => {
  const exclusions = exclusionFacts()[0]?.[1].exclusions ?? [];
  const vm = statusModel(fakeFacts({ exclusions }));
  assert.equal(vm.kind, "synced");
  assert.ok(vm.extra.includes("1 file is not synced on this device."));
});

test("a long label is cut in the middle in the status bar", () => {
  const vm = statusModel(
    fakeFacts({
      status: fakeStatus("syncing"),
      host: {
        transfer: { direction: "upload", path: `${"long ".repeat(20)}.mp4`, percent: 62 },
      },
    }),
  );
  const shown = textOf(statusBarView(vm)).replace("Sync status: ", "");
  assert.ok([...shown].length <= LABEL_MAX);
  assert.match(shown, /62%$/);
});

test("a server pause whose reason is not known names none", () => {
  const at = (pauseReason: (typeof PAUSE_REASONS)[number] | null): string =>
    statusModel(
      fakeFacts({
        status: fakeStatus("error", { nextStep: "wait-for-owner" }),
        host: { pauseReason },
      }),
    ).what;
  assert.equal(at(null), "The server has paused sync.");
  assert.equal(new Set(PAUSE_REASONS.map(at)).size, PAUSE_REASONS.length);
});

// Items

test("every item says what happened, what is kept and what to do", () => {
  for (const [, facts] of [...itemFacts(), ...exclusionFacts()]) {
    for (const item of [...needsYouModel(facts).items, ...(notHereModel(facts)?.items ?? [])]) {
      says(item);
      assert.ok(item.icons.length > 0);
    }
  }
});

test("every blocked reason has its own words, and a later one is still shown", () => {
  const title = (reason: string): string =>
    needsYouModel(fakeFacts({ blocked: [fakeBlocked(reason as never, "a.md")] })).items[0]?.what ??
    "";
  const all = BLOCKED_REASONS.map(title);
  assert.equal(new Set(all).size, all.length);
  assert.match(title("later"), /does not know/);
});

test("an item with nothing more known makes no guess", () => {
  const [item] = needsYouModel(
    fakeFacts({ blocked: [fakeBlocked("path-collision", "Daily/N.md")] }),
  ).items;
  assert.doesNotMatch(item?.what ?? "", /already has/);
  const [old] = needsYouModel(fakeFacts({ held: [fakeHeld("a.md")] })).items;
  assert.match(old?.what ?? "", /deleted or moved/, "the core does not say which");
});

test("FR-134: a waiting delete offers no download, and no item offers a delete", () => {
  for (const [state, facts] of itemFacts()) {
    for (const item of needsYouModel(facts).items) {
      for (const b of item.buttons) {
        assert.doesNotMatch(b.label, /^delete/i, state);
        assert.doesNotMatch(b.action.kind, /delete/, state);
      }
    }
  }
  const held = needsYouModel(fakeFacts({ missing: [fakeMissing("a.md", "hold-1")] })).items[0];
  assert.deepEqual(
    held?.buttons.map((b) => b.action.kind),
    ["open-server-page"],
  );
});

test("FR-138: removing a copy is off when the server can't be asked, and says why", () => {
  const off = (facts: Parameters<typeof needsYouModel>[0]): string | null | undefined =>
    needsYouModel(facts).items[0]?.buttons[1]?.off;
  const held = [fakeHeld("a.md")];
  assert.equal(off(fakeFacts({ held })), null);
  assert.match(off(fakeFacts({ held, status: fakeStatus("offline") })) ?? "", /can't reach it/);
  assert.match(
    off(fakeFacts({ held, status: fakeStatus("error", { nextStep: "update-app" }) })) ?? "",
    /Not possible now/,
  );
});

test("FR-118: one action covers every old copy", () => {
  const two = needsYouModel(fakeFacts({ held: [fakeHeld("a.md"), fakeHeld("b.md")] }));
  assert.deepEqual(
    two.bulk.map((b) => b.label),
    ["Keep all", "Remove all 2 copies"],
  );
  const many = needsYouModel(
    fakeFacts({ held: Array.from({ length: GROUP_FROM }, (_, i) => fakeHeld(`${i}.md`)) }),
  );
  assert.equal(many.items.length, 1);
  assert.equal(many.count, GROUP_FROM);
  assert.equal(many.items[0]?.paths.length, GROUP_FROM);
  assert.equal(needsYouModel(fakeFacts({ held: [fakeHeld("a.md")] })).bulk.length, 0);
});

test("keeping an old copy is not said to end it: the core keeps the item", () => {
  const [item] = needsYouModel(fakeFacts({ held: [fakeHeld("a.md")] })).items;
  assert.match(item?.todo ?? "", /stays in this list/);
});

test("the confirmation to remove a copy keeps by default", () => {
  const vm = removeCopyModel("a.md");
  assert.equal(vm.safe.label, "Keep");
  assert.equal(vm.act.style, "danger");
  assert.deepEqual(coreChoice(vm.act.action), {
    item: "held",
    path: "a.md",
    choice: "remove-local-copy",
  });
});

test("the choices handed to the core are the protocol's and no other", () => {
  const choices = DEVICE_ACTION_KINDS.map((kind) => coreChoice({ kind, target: "x" })).filter(
    (c) => c !== null,
  );
  assert.equal(choices.length, 7);
  for (const c of choices) {
    assert.ok(["keep", "remove-local-copy", "download-again", "send"].includes(c.choice));
  }
  // The core's own list of them.
  const inputs = readSource("device-core/src/inputs.ts");
  assert.match(
    inputs,
    /item: "kept-copy"; readonly path: VaultPath; readonly choice: "keep" \| "send"/,
  );
});

test("Download again is offered only where the core offers it, and says why not", () => {
  const item = fakeMissing("a.md");
  const refused = {
    ...fakeBlocked("path-rejected", "b.md"),
    fileId: item.fileId,
    operationId: "op-1" as never,
  };
  const facts = (over: Parameters<typeof fakeFacts>[0]) =>
    fakeFacts({ status: fakeStatus("error", { missingCount: 1 }), missing: [item], ...over });
  const buttons = (f: ReturnType<typeof fakeFacts>) =>
    needsYouModel(f).items[0]?.buttons.map((b) => b.action.kind) ?? [];
  assert.ok(buttons(facts({})).includes("choose-download-again"));
  const moved = facts({ blocked: [refused] });
  assert.deepEqual(buttons(moved).includes("choose-download-again"), false);
  assert.equal(whyNoDownload(item, moved), "move-refused");
  const skipped = facts({
    exclusions: [{ fileId: item.fileId, path: item.path, kind: "excluded" }],
  });
  assert.deepEqual(buttons(skipped), ["choose-keep-missing", "choose-folders"]);
  assert.match(needsYouModel(skipped).items[0]?.what ?? "", /skipped here/);
  assert.deepEqual(coreChoices({ kind: "choose-download-all" }, skipped), []);
  const record = readSource("device-core/src/queue/record.ts");
  const quoted = PATH_REFUSALS.map((reason) => `"${reason}"`).join(", ");
  assert.ok(record.includes(`PATH_REFUSALS: readonly string[] = [${quoted}];`));
  const line = activityModel([{ ...fakeEvent("missing-item"), reason: "excluded" }], FAKE_CLOCK)
    .days[0]?.rows[0];
  assert.match(line?.text ?? "", /skipped on this device/);
  const kept = activityModel([{ ...fakeEvent("kept-copy"), path: "k.md" }], FAKE_CLOCK).days[0]
    ?.rows[0];
  assert.match(kept?.text ?? "", /Send to the server/);
});

// Held delete prompt

test("the prompt for a paused delete decides nothing and shows the first files", () => {
  assert.equal(heldDeletePromptModel([fakeMissing("a.md")]), null);
  const waiting = Array.from({ length: 8 }, (_, i) => fakeMissing(`${i}.md`, `hold-${i}`));
  const vm = heldDeletePromptModel(waiting);
  assert.ok(vm !== null);
  says(vm);
  assert.equal(vm.paths.length, 5);
  assert.equal(vm.more, "and 3 more files");
  assert.deepEqual(
    vm.buttons.map((b) => b.action.kind),
    ["close", "open-server-page"],
  );
});

// Conflict

test("the conflict view: labels of constitution VI, and every state says all three", () => {
  for (const [state, facts] of conflictFacts()) {
    const vm = conflictModel(facts);
    says(vm);
    for (const c of vm.columns) assert.ok(["This device", "Server"].includes(c.label), state);
  }
});

test("a choice that deletes a version waits until the server is known to have both", () => {
  for (const [, facts] of conflictFacts()) {
    const vm = conflictModel(facts);
    for (const b of vm.buttons) {
      if (b.action.kind === "use-this-device" || b.action.kind === "use-server") {
        assert.equal(b.off === null, facts.bothOnServer === true);
      }
      if (b.action.kind === "keep-both") assert.equal(b.off, null);
    }
  }
});

test("the difference holds every line of both versions, in order", () => {
  const a = "one\ntwo\nthree\nfour";
  const b = "one\n2\nthree\nfour\nfive";
  const lines = diffLines(a, b);
  const of = (kind: string): string =>
    lines
      .filter((l) => l.kind === "same" || l.kind === kind)
      .map((l) => l.text)
      .join("\n");
  assert.equal(of("this-device"), a);
  assert.equal(of("server"), b);
  assert.deepEqual(
    lines.map((l) => l.kind),
    ["same", "this-device", "server", "same", "same", "server"],
  );
  assert.deepEqual(
    diffLines("", "").map((l) => l.kind),
    ["same"],
  );
});

// History

test("history: nothing is offered for content that is not known to be kept", () => {
  for (const contentKept of [false, null]) {
    const vm = historyModel(fakeHistory({ entries: [fakeEntry({ contentKept })] }));
    assert.deepEqual(vm.days[0]?.entries[0]?.buttons, []);
  }
});

test("history: the current version has no restore, and a pause says why", () => {
  const vm = historyModel(fakeHistory({ restoreOff: "Not possible while sync is paused." }));
  const [current, older] = vm.days.flatMap((d) => d.entries);
  assert.deepEqual(
    current?.buttons.map((b) => b.label),
    ["View"],
  );
  assert.equal(older?.buttons.at(-1)?.off, "Not possible while sync is paused.");
});

test("history: a missing time is said, never invented", () => {
  const vm = historyModel(fakeHistory({ entries: [fakeEntry({ atMs: null, deviceName: null })] }));
  assert.equal(vm.days[0]?.day, "Time not recorded");
  assert.equal(vm.days[0]?.entries[0]?.time, null);
  assert.equal(vm.days[0]?.entries[0]?.text, "Edited by a device.");
});

test("history: restoring adds a version", () => {
  const vm = restoreVersionModel("a.md", null, "r1");
  assert.match(vm.body.join(" "), /Nothing is removed from the history/);
});

// Activity

test("every code of the core and every wanted one has words; a later one shows its code", () => {
  for (const code of [...CORE_MESSAGE_CODES, ...WANTED_MESSAGE_CODES]) {
    const row = activityModel([fakeEvent(code)], FAKE_CLOCK).days[0]?.rows[0];
    assert.ok(row !== undefined && !row.text.includes("does not know"), code);
  }
  const later = activityModel([fakeEvent("later-code")], FAKE_CLOCK).days[0]?.rows[0];
  // The code is for support: it stands under the details, and never in the sentence.
  assert.deepEqual(later?.details?.rows[0], ["Code", "later-code"]);
  assert.doesNotMatch(later?.text ?? "", /later-code/);
  assert.match(later?.text ?? "", /does not know/);
});

test("the list is newest first, by day, and cut at its limit", () => {
  const events = Array.from({ length: ACTIVITY_MAX + 1 }, (_, i) =>
    fakeEvent("merged", { id: String(i), atMs: ago(i * 60_000) }),
  );
  const vm = activityModel([...events].reverse(), FAKE_CLOCK);
  assert.equal(vm.days.flatMap((d) => d.rows).length, ACTIVITY_MAX);
  assert.equal(vm.days[0]?.rows[0]?.id, "0");
  assert.notEqual(vm.more, null);
  const days = activityModel(
    [0, 1, 2].map((d) => fakeEvent("sent", { id: String(d), atMs: ago(d * DAY) })),
    FAKE_CLOCK,
  ).days.map((d) => d.day);
  assert.deepEqual(days, ["Today", "Yesterday", "27 Nov 2026"]);
});

test("ordinary syncing shows no notice, and one that needs the user stays", () => {
  assert.equal(noticeModel(fakeEvent("sent")), null);
  assert.equal(noticeModel(fakeEvent("retry-later")), null);
  assert.equal(noticeModel(fakeEvent("blocked-item"))?.secondsShown, null);
  assert.equal(noticeModel(fakeEvent("merged"))?.secondsShown, 8);
});

// Settings

test("settings: one screen, no word settings, and only a connect row before connecting", () => {
  const vm = settingsModel(fakeFacts());
  for (const row of [...vm.rows, ...vm.folders, ...vm.advanced]) {
    assert.doesNotMatch(row.name, /settings/i);
  }
  assert.match(vm.footer, /not affiliated with Obsidian/);
  const before = settingsModel(fakeFacts({ connected: false, status: null }));
  assert.equal(before.rows.length + before.folders.length + before.advanced.length, 0);
  assert.equal(before.status.kind, "not-connected");
});

test("settings: no status bar switch on a phone", () => {
  const ids = settingsModel(fakeFacts({ host: { platform: "mobile" } })).advanced.map((r) => r.id);
  assert.ok(!ids.includes("status-bar"));
});

test("skipped folders: one line says that skipping deletes nothing, and each folder what it holds back", () => {
  const facts = fakeFacts({
    host: {
      skippedFolders: ["archive", "old", "gone"],
      folders: {
        archive: { notHere: 1_204, unsent: 0, exists: true },
        old: { notHere: 0, unsent: 2, exists: true },
        gone: { notHere: 0, unsent: 0, exists: false },
      },
    },
  });
  const [row] = settingsModel(facts).folders;
  assert.match(row?.description ?? "", /Skipping deletes nothing\./);
  assert.deepEqual(
    row?.paths.map((p) => [p.path, p.line, p.button.action]),
    [
      [
        "archive",
        "1,204 files on the server are not on this device.",
        { kind: "remove-folder", target: "archive" },
      ],
      [
        "old",
        "Every file of the server in it is also here.",
        { kind: "remove-folder", target: "old" },
      ],
      [
        "gone",
        "There is no folder of this name in the vault now. Nothing is skipped under it.",
        { kind: "remove-folder", target: "gone" },
      ],
    ],
  );
  assert.doesNotMatch(row?.more ?? "", /check of all files/);
  const checking = settingsModel(
    fakeFacts({
      host: { fullCheck: { reason: "first-sync", done: null, total: null }, skippedFolders: [] },
    }),
  ).folders[0];
  assert.match(checking?.more ?? "", /used before the check writes or sends anything more/);
  assert.equal(
    settingsModel(fakeFacts({ host: { skippedFolders: [] } })).folders[0]?.description,
    "No folders are skipped. Skipping deletes nothing.",
  );
});

test("skipping a folder with changes not sent yet keeps syncing by default, and deletes nothing", () => {
  const vm = skipFolderModel("work", 3);
  assert.equal(vm.title, 'Skip "work" on this device?');
  const body = vm.body.join(" ");
  assert.match(body, /3 changes in this folder were not sent yet\. They are still sent/);
  assert.match(body, /Nothing is deleted, here or on the server\./);
  assert.deepEqual(vm.safe.action, { kind: "close" });
  assert.equal(vm.safe.style, "main");
  assert.notEqual(vm.act.style, "danger");
  assert.deepEqual(vm.act.action, { kind: "skip-folder", target: "work" });
});

test("the folders offered to skip: no hidden one, none skipped already or inside one, sorted", () => {
  assert.deepEqual(
    skippableFolders(
      ["work", "archive/2024", ".obsidian", "a/.hidden/x", "archive", "Notes", "work/sub", "/"],
      ["work"],
    ),
    ["archive", "archive/2024", "Notes"],
  );
  const notice = undoNotice("done", { kind: "remove-folder", target: "x" });
  assert.deepEqual(notice.button?.action, { kind: "remove-folder", target: "x" });
  assert.equal(notice.button?.label, "Undo");
});

test("disconnecting names the changes that stay only here", () => {
  const body = (queueLength: number): string =>
    disconnectModel(fakeFacts({ status: fakeStatus("offline", { queueLength }) })).body.join(" ");
  assert.match(body(3), /3 changes were not sent yet/);
  assert.match(body(0), /No change is waiting/);
});

test("a server that has no admin yet, or asks to wait, is not called offline", () => {
  const at = (state: "offline" | "syncing" | "synced" | "error") =>
    statusModel(fakeFacts({ status: fakeStatus(state), host: { serverSays: "setup-first" } }));
  const vm = at("offline");
  assert.equal(vm.label, "Set up the server first");
  assert.equal(vm.buttons[0]?.action.kind, "open-server-page");
  assert.equal(at("syncing").kind, "setup-first");
  assert.equal(at("synced").kind, "synced", "only the core says synced");
  assert.notEqual(at("error").kind, "setup-first");
  const none = fakeFacts({ status: null, host: { serverSays: "rate-limited" } });
  assert.equal(statusModel(none).label, "Server asks to wait");
  const off = fakeFacts({ connected: false, host: { serverSays: "setup-first" } });
  assert.equal(statusModel(off).kind, "not-connected");
});

// Pairing

test("every pairing problem says that nothing was changed and what to do", () => {
  for (const problem of PAIRING_PROBLEMS) {
    const vm = pairingModel({ ...FAKE_PAIRING, problem });
    const text = vm.problem ?? vm.fields.find((f) => f.problem !== null)?.problem ?? "";
    assert.match(text, /Nothing on this device was changed\. \w/, problem);
  }
});

test("constitution V: another sync tool, sure, stops the first sync; maybe asks first", () => {
  const start = (certainty: "sure" | "maybe", understood: boolean): string | null | undefined =>
    pairingModel({
      ...FAKE_PAIRING,
      step: 3,
      otherSync: { tool: "Syncthing", certainty, understood },
    }).buttons[0]?.off;
  assert.notEqual(start("sure", true), null);
  assert.notEqual(start("maybe", false), null);
  assert.equal(start("maybe", true), null);
});

test("the steps of connecting never lose what was typed, and each has a way on", () => {
  for (const [state, facts] of pairingFacts()) {
    const vm = pairingModel(facts);
    assert.ok(vm.buttons.length > 0, state);
    assert.ok(vm.title !== "", state);
    for (const field of vm.fields) {
      assert.equal(field.value, facts[field.name as "address" | "code" | "deviceName"]);
    }
  }
});

test("a code is shown in groups, whatever was typed", () => {
  assert.equal(groupCode("k7m49qxt"), "K7M4 9QXT");
  assert.equal(groupCode(" K7M4-9QXT "), "K7M4 9QXT");
  assert.equal(groupCode(""), "");
});

test("a step of the connection test that was not tried is not shown as passed", () => {
  const vm = connectionTestModel({
    answers: "failed",
    secure: "not-tried",
    ourServer: "not-tried",
    versions: "not-tried",
  });
  assert.deepEqual(
    vm.steps.map((s) => s.result),
    ["failed", "not-tried", "not-tried", "not-tried"],
  );
  assert.match(vm.steps[0]?.todo ?? "", /Your files are not affected/);
});

// Fake source

test("the fake source answers a choice only as the core would", () => {
  const item = fakeHeld("a.md");
  const key = itemKey({ list: "held", item });
  const waiting = fakeMissing("b.md", "hold-1");
  let calls = 0;
  const online = new FakeDeviceSource(fakeFacts({ held: [item], missing: [waiting] }));
  const stop = online.subscribe(() => {
    calls += 1;
  });
  online.act({ kind: "choose-keep-held", target: "a.md" });
  online.act({ kind: "choose-download-again", target: waiting.fileId });
  assert.equal(calls, 0, "keep changes nothing, and a held delete can't be downloaded");
  online.act({ kind: "choose-remove-held", target: "a.md" });
  assert.equal(online.facts().host.extras[key]?.choice, "working");
  assert.equal(online.facts().held.length, 1, "nothing is removed before the server answers");
  stop();
  online.act({ kind: "choose-remove-all-held" });
  assert.equal(calls, 1);
  const offline = new FakeDeviceSource(fakeFacts({ held: [item], status: fakeStatus("offline") }));
  offline.act({ kind: "choose-remove-held", target: "a.md" });
  assert.equal(offline.facts().host.extras[key]?.choice, "not-confirmed");
});

// Agreement with the core, read as text

const quoted = (text: string): string[] =>
  [...text.matchAll(/"([a-z-]+)"/g)].map((m) => m[1] as string);

test("the next steps are the device core's", () => {
  const source = readSource("device-core/src/status.ts");
  const block = /STATUS_NEXT_STEPS = \{([^}]*)\}/.exec(source)?.[1] ?? "";
  const steps = [...block.matchAll(/: "([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...NEXT_STEPS].sort(), [...steps].sort());
});

test("the message codes are the device core's", () => {
  const files = [
    "cold-start/reconcile.ts",
    "pull/apply-entry.ts",
    "pull/fetch-current.ts",
    "pull/intents.ts",
    "pull/occupied.ts",
    "push/outcomes.ts",
    "queue/record.ts",
    "server-capabilities.ts",
    "spin-guard.ts",
    "user-choices.ts",
  ].map((name) => readSource(`device-core/src/${name}`));
  const codes = new Set<string>(["stop-pair-again"]); // `rejections.ts` sends its reaction's name
  for (const source of files) {
    for (const m of source.matchAll(/notify-user"(?: as const)?,\s*code: "([a-z-]+)"/g)) {
      codes.add(m[1] as string);
    }
    for (const m of source.matchAll(/notice\(effects, "([a-z-]+)"/g)) codes.add(m[1] as string);
  }
  assert.deepEqual([...CORE_MESSAGE_CODES].sort(), [...codes].sort());
});

test("the choices and the pause reasons are the cores'", () => {
  const ports = readSource("protocol/src/ports/index.ts");
  assert.match(ports, /HeldItemChoice = "keep" \| "remove-local-copy"/);
  assert.match(ports, /MissingItemChoice = "keep" \| "download-again"/);
  const holds = /SyncHoldReason =([^;]*);/.exec(
    readSource("server-core/src/ports/entities-device.ts"),
  )?.[1];
  assert.deepEqual(
    [...PAUSE_REASONS].sort(),
    [...quoted(holds ?? ""), "plain-file-pending"].sort(),
  );
});

test("conflicts: Keep both first; giving up a version is offered only when safe, else why not", () => {
  const facts = {
    path: "a.md",
    thisDevice: { path: "a-x.md", sizeBytes: 5, text: "mine" },
    server: { path: "a.md", sizeBytes: 7, text: "server" },
  };
  const safe = conflictModel({ ...facts, bothOnServer: true, whyNot: null, copyOff: null });
  assert.deepEqual(
    safe.buttons.map((b) => [b.label, b.off]),
    [
      ["Keep both", null],
      ["Keep this device's version", null],
      ["Keep the server's version", null],
      ["Open both in the editor", null],
    ],
  );
  const unsafe = conflictModel({ ...facts, bothOnServer: false, whyNot: "Not possible now: x." });
  assert.deepEqual(
    unsafe.buttons.slice(1, 3).map((b) => b.off),
    ["Not possible now: x.", "Not possible now: x."],
  );
  const picture = conflictModel({ ...facts, bothOnServer: true, copyOff: "text only" });
  assert.deepEqual(
    picture.buttons.slice(1, 3).map((b) => b.off),
    ["text only", null],
  );
  const other = conflictModel({ ...facts, bothOnServer: true, copyMadeHere: false });
  assert.deepEqual(
    other.columns.map((c) => c.label),
    ["Conflict copy", "Server"],
  );
  assert.equal(other.buttons[1]?.label, "Keep the conflict copy's version");
  const ask = keepVersionModel("server", "a.md", "a-x.md");
  assert.equal(ask.safe.label, "Keep both");
  assert.equal(ask.act.style, "danger");
  assert.deepEqual(ask.act.action, { kind: "keep-server-version", target: "a.md" });
  assert.match(ask.body.join(" "), /history/);
  const list = textOf(
    conflictListView({
      pairs: [{ path: "a.md", copyPath: "a-x.md", copyMadeHere: true }],
      fromServer: false,
    }),
  );
  assert.match(list, /only the conflict copies this device made/);
  assert.match(textOf(conflictListView({ pairs: [], fromServer: true })), /No conflicts\./);
});

test("this device: a name the server takes, and size limits a phone can read", () => {
  assert.equal(deviceNameProblem("  "), "Type a name.");
  assert.equal(deviceNameProblem("x".repeat(101)), "Use at most 100 characters.");
  assert.equal(deviceNameProblem("a\u0007b"), "Use only characters you can see.");
  assert.equal(deviceNameProblem(" Kitchen phone "), null);
  const rename = renameDeviceDialog("Phone", "Type a name.");
  assert.equal(rename.blocks.find((b) => b.kind === "field")?.kind, "field");
  assert.deepEqual(rename.dismiss, { kind: "close" });
  const ceiling = 50 * 1024 * 1024;
  assert.deepEqual(sizeLimitChoices(true, ceiling), [5e6, 10e6, 20e6, ceiling]);
  assert.ok(sizeLimitChoices(true, ceiling).every((size) => size !== null && size <= ceiling));
  assert.deepEqual(sizeLimitChoices(false, null), [50e6, 200e6, 1e9, null]);
  const dialog = sizeLimitDialog(ceiling, true, ceiling);
  assert.deepEqual(
    dialog.buttons.map((b) => [b.label, b.off !== null]),
    [
      ["5 MB", false],
      ["10 MB", false],
      ["20 MB", false],
      ["52 MB", true],
      ["Cancel", false],
    ],
  );
  assert.equal(dialog.buttons[dialog.focus]?.label, "Cancel");
  assert.match(
    dialog.blocks.map((b) => (b.kind === "text" ? b.text : "")).join(" "),
    /Nothing is deleted/,
  );
});
