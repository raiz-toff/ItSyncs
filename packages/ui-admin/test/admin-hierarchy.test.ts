/**
 * The server's pages at a glance: one line, one reason, one action; choosing among many; keys; and the
 * tour page, which is one file and asks no other for anything.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { textOf, type VElement, type VNode, walk } from "@obsidockd/ui";
import { auditMoves, auditNarrow, parseCss, visibleText } from "@obsidockd/ui/testing";
import {
  ADMIN_ACTION_KINDS,
  ADMIN_SHORTCUTS,
  alertsModel,
  alertsView,
  bannerModel,
  decisionsModel,
  decisionsView,
  deleteGroupKey,
  devicesModel,
  devicesView,
  healthModel,
  healthView,
  historyPageModel,
  historyPageView,
  mooringModel,
  pageModel,
  STEPS,
  selectedActions,
} from "@obsidockd/ui-admin";
import { tourPage } from "../preview/build.js";
import {
  adminScenes,
  decisionServers,
  deviceStates,
  fakeAlert,
  fakeDevice,
  fakeFinding,
  fakeHold,
  fakeServer,
  fleet,
  healthServers,
  historyPages,
  pausedServers,
} from "../preview/scenes.js";

const css = (name: string): string =>
  readFileSync(fileURLToPath(import.meta.resolve(`@obsidockd/ui-admin/styles/${name}`)), "utf8");

const all = (root: VNode, className: string): VElement[] =>
  [...walk(root)]
    .map(({ node }) => node)
    .filter((node) =>
      String(node.attrs.class ?? "")
        .split(" ")
        .includes(className),
    );

test("every state has one short reason that is a sentence and names no file", () => {
  const decisions = decisionServers().map(([, f]) => decisionsModel(f));
  const lines = [
    ...deviceStates().flatMap(([, d]) =>
      devicesModel(fakeServer({ devices: [d] })).rows.map((r) => r.line),
    ),
    ...pausedServers().map(([, f]) => bannerModel(f)?.line ?? ""),
    ...decisions.flatMap((d) =>
      [...d.waiting, ...d.decided, ...d.heldFindings, ...d.findings].map((x) => x.line),
    ),
    ...alertsModel(
      fakeServer({ alerts: ["quota", "wrong-volume", "later"].map((k) => fakeAlert(k)) }),
    ).rows.map((r) => r.line),
  ];
  for (const line of lines) {
    assert.match(line, /^[A-Z0-9][^"]*\.$/, line);
    assert.ok(line.length <= 72, `${line.length}: ${line}`);
  }
});

test("codes and explanations are closed in every state", () => {
  for (const { component, state, tree } of adminScenes()) {
    for (const { node } of walk(tree)) {
      const opens = node.tag === "details" && node.attrs.open === true;
      if (opens) {
        assert.ok(
          String(node.attrs.class).includes("itsyncs-closed"),
          `${component}: ${state} opens more than a list that needs the owner`,
        );
      }
    }
    assert.doesNotMatch(visibleText(tree), /Last refusal code|Protocol version/);
  }
});

test("a line has at most one button, and it never deletes", () => {
  for (const { component, state, tree } of adminScenes()) {
    for (const act of all(tree, "itsyncs-item-act")) {
      const buttons = [...walk(act)].filter(({ node }) => node.tag === "button");
      assert.ok(buttons.length <= 1, `${component}: ${state}`);
      for (const { node } of buttons) {
        assert.doesNotMatch(String(node.action?.kind), /delete|remove|accept/);
      }
    }
  }
});

test("the healthy overview says one thing first, and its checks are closed", () => {
  const facts = fakeServer({
    devices: [fakeDevice(), fakeDevice({ device: "2" }, { name: "Phone", kind: "phone" })],
  });
  const vm = healthModel(facts);
  assert.equal(vm.sentence, "Nothing needs attention.");
  assert.equal(vm.tone, "good");
  assert.match(vm.lead, /^All 2 devices had every change when they were last seen\./);
  assert.ok(vm.quiet);
  assert.equal(all(healthView(vm), "mod-cta").length, 0);
});

test("the overview opens the checks when one of them needs the owner", () => {
  for (const [state, facts] of healthServers()) {
    const vm = healthModel(facts);
    const bad = vm.rows.some((r) => ["attention", "stopped"].includes(r.badge.tone));
    assert.equal(vm.quiet, !bad, state);
    const closed = all(healthView(vm), "itsyncs-closed")[0];
    assert.equal(closed?.attrs.open, bad, state);
  }
});

test("a number of devices is the number that had every change, never more", () => {
  for (const n of [0, 1, 2]) {
    const devices = [0, 1].map((i) => fakeDevice({ device: `${i}`, lag: i < n ? 0 : 3 }));
    const { lead } = healthModel(fakeServer({ devices }));
    assert.match(lead, [/^No device/, /^1 of 2 devices/, /^All 2 devices/][n] as RegExp);
  }
});

// The device line

test("each device stands in one place of the line, by changes and never by time", () => {
  const facts = fleet();
  const vm = mooringModel(facts);
  assert.deepEqual(
    vm?.steps.map((s) => [s.id, s.boats.map((b) => b.name)]),
    [
      ["away", ["Spare"]],
      ["thousands", []],
      ["hundreds", ["Attic laptop"]],
      ["tens", ["Kitchen tablet"]],
      ["few", ["Old phone"]],
      ["current", ["Laptop", "Phone", "Desktop in the study"]],
    ],
  );
  assert.match(vm?.elsewhere ?? "", /^Connected, has not synced yet: "New phone"\.$/);
  assert.match(vm?.summary ?? "", /Up to date: 3\./);
  const edge = (lag: number): string | undefined =>
    mooringModel(fakeServer({ devices: [fakeDevice({ lag })] }))?.steps.find(
      (s) => s.boats.length > 0,
    )?.id;
  assert.deepEqual([0, 1, 9, 10, 99, 100, 999, 1000].map(edge), [
    "current",
    "few",
    "few",
    "tens",
    "tens",
    "hundreds",
    "hundreds",
    "thousands",
  ]);
  assert.equal(mooringModel(fakeServer({ devices: [] })), null);
  assert.equal(vm?.steps.length, STEPS.length);
});

test("many devices in one place are four names and a number", () => {
  const devices = Array.from({ length: 30 }, (_, i) => fakeDevice({ device: `d${i}` }));
  const current = mooringModel(fakeServer({ devices }))?.steps.at(-1);
  assert.equal(current?.boats.length, 4);
  assert.equal(current?.more, 26);
});

test("devices that need the owner come first, and the others keep their order", () => {
  const names = devicesModel(fleet()).rows.map((r) => r.name);
  assert.deepEqual(names.slice(0, 2), ["Kitchen tablet", "Spare"]);
  assert.deepEqual(names.slice(2, 5), ["Laptop", "Phone", "Desktop in the study"]);
});

test("the menu of a device is a popover its button names, and works without script", () => {
  const tree = devicesView(devicesModel(fleet()));
  const pops = [...walk(tree)].map((w) => w.node).filter((n) => n.attrs.popover === "auto");
  assert.equal(pops.length, 8);
  for (const pop of pops) {
    const by = [...walk(tree)].filter(({ node }) => node.attrs.popovertarget === pop.attrs.id);
    assert.equal(by.length, 1);
  }
});

// Choosing among deletes

const holds = Array.from({ length: 320 }, (_, i) =>
  fakeHold({ holdId: `hold-${i}`, path: `Old/${i}.md` }),
);
const key = deleteGroupKey(holds[0] as (typeof holds)[0]);

test("some files of a group are chosen, and decided one by one as the core takes them", () => {
  const facts = fakeServer({ holds });
  const none = decisionsModel(facts).waiting[0]?.selection;
  assert.deepEqual(none?.buttons, []);
  const some = decisionsModel(facts, ["hold-1", "hold-7"]).waiting[0];
  assert.deepEqual(
    some?.selection?.buttons.map((b) => [b.label, b.style, b.action.kind]),
    [
      ["Restore 2 files", "plain", "restore-selected"],
      ["Delete 2 files", "danger", "ask-accept-selected"],
    ],
  );
  assert.deepEqual(
    some?.buttons.map((b) => b.action.kind),
    ["restore-hold", "ask-accept-hold", "decide-later"],
    "the actions for all of them stay",
  );
  assert.deepEqual(
    selectedActions({ kind: "restore-selected", target: key }, ["hold-1", "hold-7"], facts),
    [
      { kind: "restore-hold", target: "hold-1" },
      { kind: "restore-hold", target: "hold-7" },
    ],
  );
  assert.deepEqual(
    selectedActions({ kind: "ask-accept-selected", target: key }, ["hold-1"], facts),
    [],
    "asking decides nothing",
  );
});

test("a file that was decided, or is in another group, is never decided by a choice", () => {
  const facts = fakeServer({
    holds: [
      fakeHold({ holdId: "1" }),
      fakeHold({ holdId: "2", state: "restored" }),
      fakeHold({ holdId: "3", deviceId: "device-2" }),
    ],
  });
  const target = deleteGroupKey(facts.holds[0] as (typeof facts.holds)[0]);
  assert.deepEqual(selectedActions({ kind: "accept-selected", target }, ["1", "2", "3"], facts), [
    { kind: "accept-hold", target: "1" },
  ]);
});

test("one file has nothing to choose, and nothing can be chosen while sync is paused", () => {
  assert.equal(
    decisionsModel(fakeServer({ holds: holds.slice(0, 1) })).waiting[0]?.selection,
    null,
  );
  const paused = decisionsModel(fakeServer({ phase: "held", holds }), ["hold-1"]).waiting[0];
  for (const b of paused?.selection?.buttons ?? [])
    assert.match(b.off ?? "", /Nothing was changed/);
});

test("restoring is the one filled button, and thousands of files are never in the tree", () => {
  const many = Array.from({ length: 5000 }, (_, i) =>
    fakeHold({ holdId: `h${i}`, path: `Old/${i}.md` }),
  );
  const tree = decisionsView(decisionsModel(fakeServer({ holds: many })));
  const filled = all(tree, "mod-cta");
  assert.deepEqual(filled.map(textOf), ["Restore the files"]);
  assert.ok([...walk(tree)].length < 1200);
  assert.match(visibleText(tree), /Nothing has been deleted\. There is no time limit\./);
});

test("deleting is a second step: never beside Restore, never seen before it is opened", () => {
  for (const { component, state, tree } of adminScenes()) {
    for (const { node, ancestors } of walk(tree)) {
      if (!String(node.attrs.class ?? "").includes("itsyncs-btn-danger")) continue;
      if (ancestors.some((a) => a.tag === "dialog")) continue;
      const row = ancestors.at(-1) as VElement;
      const others = row.children.filter((c) => typeof c !== "string" && c.tag === "button");
      assert.equal(others.length, 1, `${component}: ${state}`);
      assert.ok(
        ancestors.some((a) => a.tag === "details"),
        `${component}: ${state}`,
      );
    }
  }
});

test("plain words: no state needs the reader to know the server's inside", () => {
  for (const { component, state, tree } of adminScenes()) {
    if (component === "Pause banner" || component === "Page" || component === "Health") continue;
    if (component === "Vaults" && state !== "open") continue;
    assert.doesNotMatch(visibleText(tree), /takes? changes/i, `${component}: ${state}`);
  }
});

test("findings of one kind are one panel, and a delete is never its button", () => {
  const findings = Array.from({ length: 500 }, (_, i) =>
    fakeFinding({ findingId: `f${i}`, path: `n/${i}.md`, state: "held" }),
  );
  const tree = decisionsView(decisionsModel(fakeServer({ findings })));
  assert.match(visibleText(tree), /Changed in the server folder 500/);
  assert.match(visibleText(tree), /Use all 500 server folder versions/);
  const missing = decisionsView(
    decisionsModel(fakeServer({ findings: [fakeFinding({ category: "missing" })] })),
  );
  const [act] = all(missing, "itsyncs-item-act");
  assert.match(textOf(act as VElement), /^Restore/);
});

test("alerts of one kind are one line with a number, and can be put away together", () => {
  const alerts = Array.from({ length: 5 }, (_, i) => fakeAlert("quota", { id: `a${i}` }));
  const vm = alertsModel(fakeServer({ alerts }));
  assert.equal(vm.dismissAll?.label, "Dismiss all 5");
  const tree = alertsView(vm);
  assert.equal(visibleText(tree).match(/The vault reached its storage limit/g)?.length, 1);
  assert.equal(all(tree, "itsyncs-item").length, 6, "each one is still there");
});

// History

test("the history page finds a file, says when none matches, and shows that a list is on its way", () => {
  const page = (state: string): string => {
    const facts = historyPages().find(([s]) => s === state)?.[1];
    assert.ok(facts !== undefined);
    return visibleText(historyPageView(historyPageModel(facts)));
  };
  assert.match(page("no match"), /No file matches "plan"/);
  assert.match(page("5,000 files"), /Choose a file to see its versions/);
  assert.match(page("a file"), /Restore/);
  const waiting = historyPages().find(([s]) => s === "files on their way")?.[1];
  assert.equal(
    all(historyPageView(historyPageModel(waiting as never)), "itsyncs-skeleton").length,
    1,
  );
});

// Keys

test("the pages' keys go somewhere or read; none decides, removes or restores", () => {
  const keys = ADMIN_SHORTCUTS.map((s) => s.keys);
  assert.equal(new Set(keys).size, keys.length);
  for (const { action } of ADMIN_SHORTCUTS) {
    assert.ok(ADMIN_ACTION_KINDS.includes(action.kind), action.kind);
    assert.match(action.kind, /^(go-|next-row|previous-row|find-file|show-shortcuts)/);
  }
  const single = keys.filter((k) => !k.includes(" "));
  assert.ok(keys.every((k) => !k.includes(" ") || !single.includes(k.split(" ")[0] as string)));
});

test("the menu shows a number, and a screen reader hears what it counts", () => {
  const vm = pageModel(fakeServer({ holds }), "health");
  const decisions = vm.menu.find((m) => m.name === "decisions");
  assert.deepEqual([decisions?.number, decisions?.waiting], [320, "320 waiting"]);
});

// Styles

test("only transform and opacity move, and nothing is wider than a phone of 320 px", () => {
  const admin = css("admin.css");
  assert.deepEqual(auditMoves(admin), []);
  assert.deepEqual(auditNarrow(admin), []);
  const tokens = css("tokens.css");
  for (const m of tokens.matchAll(/--ui-duration-\w+: (\d+)ms/g)) {
    const ms = Number(m[1]);
    assert.ok(ms === 0 || (ms >= 150 && ms <= 250), m[0]);
  }
});

test("every rule of the pages stands in a layer, and the order of the layers is said first", () => {
  const admin = css("admin.css");
  assert.match(admin, /^\/\*[\s\S]*?\*\/\n@layer base, parts, pages, places;/);
  for (const rule of parseCss(admin)) assert.notEqual(rule.layer, null, rule.selector);
});

// The tour

test("the tour is one file: no request, only its own scripts, and the six journeys", () => {
  const html = tourPage();
  assert.doesNotMatch(html, /<link|<iframe|<img|\ssrc=|@import|@font-face|url\(/i);
  const policy = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? "";
  assert.match(policy, /default-src 'none'/);
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(
    (m) => m[1] as string,
  );
  assert.equal(scripts.length, 2);
  for (const text of scripts) {
    const hash = createHash("sha256").update(text).digest("base64");
    assert.ok(policy.includes(`'sha256-${hash}'`));
  }
  const { imports } = JSON.parse(scripts[0] as string) as { imports: Record<string, string> };
  const sources = Object.values(imports).map((url) =>
    Buffer.from(url.slice(url.indexOf(",") + 1), "base64").toString(),
  );
  for (const source of sources) {
    for (const m of source.matchAll(/^(?:import|export)[^\n]*from "([^"]+)";$/gm)) {
      assert.ok(m[1] !== undefined && m[1] in imports, m[1]);
    }
    assert.doesNotMatch(source, /\bfetch\(|XMLHttpRequest|WebSocket|\bimport\(/);
  }
  const tour = sources.find((s) => s.includes("startTour")) ?? "";
  for (const id of ["pairing", "daily", "offline", "conflict", "held", "restore"]) {
    assert.ok(tour.includes(`id: "${id}"`), id);
  }
});
