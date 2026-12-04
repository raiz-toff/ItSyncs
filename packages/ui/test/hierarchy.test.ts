/**
 * What a person sees first: one clear line, one short reason, one action. The rest is one step away,
 * and nothing of it is gone.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  type ActivityEvent,
  activityModel,
  coreChoices,
  DEVICE_COMMANDS,
  FakeDeviceSource,
  foldLines,
  groupEvents,
  h,
  informationModel,
  isElement,
  itemKey,
  logoMark,
  needsYouModel,
  notHereModel,
  panelModel,
  panelView,
  statusHeaderView,
  statusModel,
  textOf,
  toHtml,
  type VElement,
  type VNode,
  walk,
} from "#src/index.js";
import {
  ago,
  auditContrast,
  auditMoves,
  auditNarrow,
  type DeviceThemeName,
  deviceScenes,
  exclusionFacts,
  FAKE_CLOCK,
  fakeBlocked,
  fakeEvent,
  fakeExclusion,
  fakeFacts,
  fakeHeld,
  fakeMissing,
  fakeStatus,
  itemFacts,
  MINUTE,
  statusFacts,
  visibleText,
} from "#src/testing/index.js";
import { DEVICE_CSS, read } from "./helpers.js";

const words = (node: VNode): number => visibleText(node).split(/\s+/).filter(Boolean).length;

const all = (root: VElement, className: string): VElement[] =>
  [...walk(root)]
    .map(({ node }) => node)
    .filter((node) =>
      String(node.attrs.class ?? "")
        .split(" ")
        .includes(className),
    );

// One line, one reason

test("every status and item has one short reason that is a sentence and names no file", () => {
  const lines = [
    ...statusFacts().map(([, f]) => statusModel(f).line),
    ...[...itemFacts(), ...exclusionFacts()].flatMap(([, f]) =>
      [...needsYouModel(f).items, ...(notHereModel(f)?.items ?? [])].map((i) => i.line),
    ),
  ];
  for (const line of lines) {
    assert.match(line, /^[A-Z0-9][^"]*\.$/, line);
    assert.ok(line.length <= 64, `${line.length}: ${line}`);
  }
});

test("the reason of a calm state fits on one line of a narrow panel, so nothing below moves", () => {
  for (const [state, facts] of statusFacts()) {
    const vm = statusModel(facts);
    const calm = ["starting", "synced", "syncing", "sending", "offline", "transfer", "full-check"];
    if (!calm.includes(vm.kind) || facts.exclusions.length > 0) continue;
    const shown = vm.progress === null ? vm.line : vm.progress.words;
    assert.ok(shown.length <= 38, `${state}: ${shown}`);
  }
});

test("the status has the same parts in the same places, with or without a progress", () => {
  const parts = (facts: Parameters<typeof statusModel>[0]): string[] =>
    statusHeaderView(statusModel(facts), { header: true })
      .children.filter(isElement)
      .map((c) => String(c.attrs.class).split(" ")[0] as string);
  const synced = parts(fakeFacts());
  for (const facts of [
    fakeFacts({ status: fakeStatus("syncing", { queueLength: 3 }) }),
    fakeFacts({ status: fakeStatus("offline", { queueLength: 3 }) }),
    fakeFacts({
      status: fakeStatus("syncing"),
      host: { fullCheck: { reason: "first-sync", done: 1, total: 9 } },
    }),
  ]) {
    assert.deepEqual(parts(facts), synced);
  }
});

test("Everything is synced: only when the core says so and no file is left out here", () => {
  for (const [state, facts] of statusFacts()) {
    const all =
      facts.connected && facts.status?.state === "synced" && facts.exclusions.length === 0;
    assert.equal(statusModel(facts).headline === "Everything is synced", all, state);
  }
  const left = statusModel(fakeFacts({ exclusions: [fakeExclusion("placeholder", "v.mp4")] }));
  assert.match(left.line, /1 file is not on this device\./);
});

test("the healthy panel is quiet: a line, when it was checked, and no button with words", () => {
  const tree = panelView(panelModel(fakeFacts(), [fakeEvent("sent")]));
  assert.match(visibleText(tree), /Everything is synced Checked 2 minutes ago\. Activity/);
  assert.ok(words(tree) <= 14, visibleText(tree));
  assert.equal(all(tree, "itsyncs-btn").length, 0);
});

test("nothing opens by itself: codes and explanations are closed in every state", () => {
  for (const { component, state, tree } of deviceScenes()) {
    for (const { node } of walk(tree)) {
      if (node.tag === "details") assert.ok(!node.attrs.open, `${component}: ${state}`);
    }
    assert.doesNotMatch(visibleText(tree), /Next step code|Last problem code|Code path-/);
  }
});

test("with nothing listed the panel is calm: the same shape in every such state", () => {
  for (const status of ["synced", "syncing", "offline"] as const) {
    assert.equal(panelModel(fakeFacts({ status: fakeStatus(status) }), []).calm, true, status);
  }
  assert.equal(panelModel(fakeFacts({ held: [fakeHeld("a.md")] }), []).calm, false);
  assert.equal(panelModel(fakeFacts(), [fakeEvent("merged")]).calm, false);
  assert.match(
    visibleText(panelView(panelModel(fakeFacts(), []))),
    /^"Family" on home\.example\.net/,
  );
});

test("the mark is one component, in the colour of its place", () => {
  const svg = toHtml(logoMark()) + toHtml(logoMark({ small: true, joining: true }));
  assert.doesNotMatch(svg, /#[0-9a-f]{3}|fill=/i);
  assert.match(read("styles/device.css"), /\.itsyncs-logo \{[^}]*fill: currentColor/);
});

test("a button that removes is never beside the one that keeps", () => {
  for (const { component, state, tree } of deviceScenes()) {
    if (component === "Buttons") continue;
    for (const { node, ancestors } of walk(tree)) {
      if (ancestors.some((a) => a.tag === "dialog") || node.tag === "dialog") continue;
      if (
        !String(node.attrs.class ?? "")
          .split(" ")
          .includes("itsyncs-actions")
      )
        continue;
      const kinds = node.children.filter(isElement).map((b) => String(b.attrs.class));
      const danger = kinds.filter((c) => c.includes("danger")).length;
      assert.ok(danger === 0 || kinds.length === 1, `${component}: ${state}`);
    }
  }
});

test("what is one step away is all there: what happened, what is kept, what to do", () => {
  for (const [state, facts] of itemFacts()) {
    const vm = needsYouModel(facts);
    const tree = panelView(panelModel(facts, []));
    const text = textOf(tree);
    for (const item of vm.items) {
      for (const part of [item.what, item.safe, item.todo]) {
        assert.ok(text.includes(part), `${state}: ${part}`);
      }
    }
  }
});

test("a line has at most one button, and it never removes anything", () => {
  for (const { component, state, tree } of deviceScenes()) {
    for (const act of all(tree, "itsyncs-item-act")) {
      const buttons = [...walk(act)].filter(({ node }) => node.tag === "button");
      assert.ok(buttons.length <= 1, `${component}: ${state}`);
      for (const { node } of buttons) {
        assert.doesNotMatch(String(node.action?.kind), /remove|delete|disconnect/);
        assert.match(textOf(node), / /, "a screen reader hears what the button is about");
      }
    }
  }
});

test("the panel says how many need the person once", () => {
  const facts = fakeFacts({
    status: fakeStatus("error", { nextStep: "review-held-items", heldCount: 1, blockedCount: 1 }),
    held: [fakeHeld("notes/a.md")],
    blocked: [fakeBlocked("path-collision", "Daily/N.md")],
  });
  const tree = panelView(panelModel(facts, []));
  assert.equal(visibleText(tree).match(/need attention|needs attention/gi)?.length, 1);
  assert.equal(
    panelModel(facts, []).status.buttons.some((b) => b.action.kind === "open-panel"),
    false,
  );
});

// Groups and bulk actions

test("items of one kind stand together, with one action for all of them", () => {
  const facts = fakeFacts({
    missing: ["a.md", "b.md", "c.md"].map((p) => fakeMissing(p)),
    held: [fakeHeld("x.md"), fakeHeld("y.md")],
    blocked: [
      fakeBlocked("verification-failed", "p.md"),
      fakeBlocked("path-collision", "N.md"),
      fakeBlocked("verification-failed", "q.md"),
    ],
  });
  const sections = needsYouModel(facts).sections;
  assert.deepEqual(
    sections.map((s) => [s.count, s.bulk.map((b) => b.label)]),
    [
      [2, ["Try now"]],
      [1, []],
      [2, ["Keep all", "Remove all 2 copies"]],
      [3, ["Download all 3"]],
    ],
  );
  const total = sections.reduce((n, s) => n + s.items.length, 0);
  assert.equal(total, needsYouModel(facts).items.length, "no item is in two groups or in none");
});

test("Download all is one choice for each file, and never for one whose delete waits (FR-134)", () => {
  const missing = [fakeMissing("a.md"), fakeMissing("b.md", "hold-1"), fakeMissing("c.md")];
  const choices = coreChoices(
    { kind: "choose-download-all" },
    { missing, blocked: [], exclusions: [] },
  );
  assert.deepEqual(
    choices.map((c) => c.item === "missing" && [c.file, c.choice]),
    [
      ["file-a.md", "download-again"],
      ["file-c.md", "download-again"],
    ],
  );
  const source = new FakeDeviceSource(fakeFacts({ missing }));
  source.act({ kind: "choose-download-all" });
  const extras = source.facts().host.extras;
  const choice = (i: number) =>
    extras[itemKey({ list: "missing", item: missing[i] as (typeof missing)[0] })]?.choice;
  assert.deepEqual([choice(0), choice(1), choice(2)], ["working", undefined, "working"]);
});

test("a list of thousands is never thousands of rows in the tree", () => {
  const facts = fakeFacts({
    held: Array.from({ length: 5000 }, (_, i) => fakeHeld(`a/${i}.md`)),
    missing: Array.from({ length: 5000 }, (_, i) => fakeMissing(`b/${i}.md`)),
    exclusions: Array.from({ length: 5000 }, (_, i) => fakeExclusion("placeholder", `c/${i}.mp4`)),
  });
  const nodes = [...walk(panelView(panelModel(facts, [])))].length;
  assert.ok(nodes < 1200, `${nodes} elements`);
});

// For your information

test("what is worth a look stands in the panel until it is put away, and does not stop Synced", () => {
  const events = [
    fakeEvent("conflict-copy", { id: "c" }),
    fakeEvent("merged", { id: "m" }),
    fakeEvent("sent", { id: "s" }),
  ];
  const vm = informationModel(events, [], FAKE_CLOCK);
  assert.deepEqual([vm?.conflicts.map((r) => r.id), vm?.rows.map((r) => r.id)], [["c"], ["m"]]);
  assert.notEqual(vm?.dismissAll, null);
  assert.deepEqual(
    informationModel(events, ["c"], FAKE_CLOCK)?.rows.map((r) => r.id),
    ["m"],
  );
  assert.equal(informationModel(events, ["c", "m"], FAKE_CLOCK), null);
  const panel = panelModel(fakeFacts({ host: { dismissed: ["c", "m"] } }), events);
  assert.equal(panel.status.kind, "synced");
  assert.equal(panel.information, null);
  assert.equal(panel.activity?.days[0]?.rows.length, 3, "the record keeps what was put away");
});

test("ordinary changes that follow each other are one line; nothing else is grouped", () => {
  const at = (code: string, minutes: number, over: Partial<ActivityEvent> = {}): ActivityEvent =>
    fakeEvent(code, { id: `${code}${minutes}`, atMs: ago(minutes * MINUTE), ...over });
  const grouped = groupEvents(
    [
      at("sent", 1),
      at("sent", 9, { count: 3 }),
      at("received", 10),
      at("sent", 12),
      at("sent", 200),
    ],
    FAKE_CLOCK,
  );
  assert.deepEqual(
    grouped.map((e) => [e.code, e.count]),
    [
      ["sent", 4],
      ["received", 1],
      ["sent", 1],
      ["sent", 1],
    ],
  );
  const problems = [at("protocol-error", 1), at("protocol-error", 2), at("retry-later", 3)];
  assert.equal(groupEvents(problems, FAKE_CLOCK).length, 3);
  const days = activityModel([at("sent", 1), at("sent", 2)], FAKE_CLOCK).days;
  assert.equal(days[0]?.rows[0]?.title, "2 changes sent");
});

test("long runs that are the same in both versions fold, and no line is lost", () => {
  const same = Array.from({ length: 20 }, (_, i) => ({ kind: "same" as const, text: `${i}` }));
  const lines = [...same, { kind: "server" as const, text: "new" }, ...same];
  const parts = foldLines(lines);
  assert.deepEqual(
    parts.map((p) => [p.folded, p.lines.length]),
    [
      [true, 17],
      [false, 7],
      [true, 17],
    ],
  );
  assert.deepEqual(
    parts.flatMap((p) => p.lines),
    lines,
  );
  assert.equal(foldLines(same)[0]?.folded, true);
});

test("every action of the status is a command of the palette", () => {
  const commands = new Set<string>(DEVICE_COMMANDS.map((c) => c.action.kind));
  for (const [, facts] of statusFacts()) {
    for (const b of statusModel(facts).buttons) {
      if (["update-plugin", "open-server-page"].includes(b.action.kind)) continue;
      assert.ok(commands.has(b.action.kind), b.action.kind);
    }
  }
});

// Themes, motion, width

const THEMES: readonly DeviceThemeName[] = [
  "theme-light",
  "theme-dark",
  "theme-light theme-contrast",
  "theme-dark theme-contrast",
  "theme-light theme-busy",
  "theme-dark theme-busy",
];

describe("4.5:1 in six sets of a theme's variables", () => {
  const css = `${read("styles/obsidian-stand-in.css")}\n${read("styles/obsidian-themes.css")}\n${read("styles/device.css")}`;
  const picked = new Map(deviceScenes().map((s) => [`${s.component} ${s.state}`, s.tree]));
  for (const theme of THEMES) {
    test(theme, () => {
      const around = [h("div", { class: theme }), h("div", { class: "itsyncs-root" })];
      const base = theme.startsWith("theme-dark") ? "dark" : "light";
      for (const [name, tree] of picked) {
        assert.deepEqual(auditContrast(tree, around, css, base), [], name);
      }
    });
  }
});

test("only transform and opacity move, and nothing is wider than a phone of 320 px", () => {
  const css = read("styles/device.css");
  assert.deepEqual(auditMoves(css), []);
  assert.deepEqual(auditNarrow(css), []);
  assert.match(css, /@container \(max-width: 480px\)/);
  assert.match(DEVICE_CSS, /\(pointer: coarse\)[^}]*--itsyncs-control: 44px/s);
});

test("the two new audits find each kind of mistake", () => {
  assert.equal(auditMoves(".a { transition: height var(--d), opacity var(--d); }").length, 1);
  assert.equal(auditMoves("@keyframes x { from { margin: 0; } to { opacity: 1; } }").length, 1);
  assert.equal(
    auditMoves("@keyframes x { from { opacity: 0; } 50% { transform: none; } }").length,
    0,
  );
  assert.equal(auditNarrow(".a { width: 400px; }").length, 1);
  assert.equal(auditNarrow(".a { min-width: 300px; }").length, 1);
  assert.equal(auditNarrow(".a { grid-template-columns: 300px 1fr; }").length, 1);
  assert.equal(
    auditNarrow(".a { grid-template-columns: repeat(auto-fit, minmax(330px, 1fr)); }").length,
    1,
  );
  assert.equal(
    auditNarrow(".a { width: min(100%, 400px); max-width: 400px; max-height: 400px; }").length,
    0,
  );
});
