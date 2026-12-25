/**
 * The rules of structure, over every state that is drawn. A browser is needed, so this is not a part
 * of `test:unit`: `npm run admin:check`.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { auditCall } from "./audit.js";
import type { Look, Page } from "./chrome.js";
import { type Demo, goTo, startDemo } from "./drive.js";
import { tableRoles, unnamed } from "./names.js";
import { OPENED, PAGES } from "./places.js";

let demo: Demo;
let page: Page;
let scenes: readonly string[] = [];
let main: readonly string[] = [];

before(async () => {
  demo = await startDemo();
  page = (await demo.browser.page()).page;
  const file = new URL("../demo-js/scenes.js", import.meta.url).href;
  const m = (await import(file)) as {
    ALL_SCENES: readonly { name: string }[];
    MAIN_SCENES: readonly { name: string }[];
  };
  scenes = m.ALL_SCENES.map((s) => s.name);
  main = m.MAIN_SCENES.map((s) => s.name);
});

after(() => demo.stop());

const PHONE: Look = { width: 375, height: 812, touch: true };
const SMALL: Look = { width: 320, height: 640, touch: true };
const TABLET: Look = { width: 768, height: 1024, touch: true };
const DESK: Look = { width: 1280, height: 900 };

/** Scenes that are one screen, whatever the page. */
const ONE_SCREEN = [
  "first start",
  "first start, secure",
  "first start, in a try",
  "first start, started directly",
  "signed out",
  "signed out, in a try",
  "signed out, started directly",
  "signed out, older server",
  "failed",
  "not offered",
];

const SET_IDS = [
  "carbon-cyan",
  "cobalt-slate",
  "obsidian-violet",
  "terminal-emerald",
  "stone-copper",
  "pure-monochrome",
];
const setCall = (set: string): string =>
  `dispatchEvent(new StorageEvent("storage", { key: "itsyncs-appearance", newValue: JSON.stringify({ set: "${set}", motion: "reduce" }) }))`;

function report(found: ReadonlyMap<string, readonly string[]>): void {
  const lines = [...found].map(
    ([problem, at]) => `${problem}   (${at.length}: ${at.slice(0, 3).join("; ")})`,
  );
  assert.deepEqual(lines, []);
}

async function sweep(
  list: readonly string[],
  look: Look,
  over: { more?: string; target?: number; contrast?: boolean; before?: string } = {},
): Promise<void> {
  const found = new Map<string, string[]>();
  const note = (problem: string, at: string): void => {
    found.set(problem, [...(found.get(problem) ?? []), at]);
  };
  await page.look(look);
  for (const name of list) {
    await page.open(demo.url(name, "overview", over.more ?? ""));
    if (over.before !== undefined) await page.run(over.before);
    for (const place of ONE_SCREEN.includes(name) ? PAGES.slice(0, 1) : PAGES) {
      await page.hash(`#/${place}`);
      await page.run("new Promise((r) => setTimeout(r, 30))");
      const problems = await page.run<string[]>(
        auditCall({ target: over.target ?? 44, contrast: over.contrast ?? true }),
      );
      for (const p of problems) note(p, `${name} / ${place}`);
    }
  }
  for (const p of page.problems.splice(0)) note(`the page: ${p}`, "any");
  report(found);
}

test("every state at 320 px", () => sweep(scenes, SMALL));
test("every state at 1280 px, dark", () => sweep(scenes, { ...DESK, dark: true }));
test("the main states at 375 px", () => sweep(main, PHONE));
test("the main states at 375 px, dark", () => sweep(main, { ...PHONE, dark: true }));
test("the main states at 768 px", () => sweep(main, TABLET));
test("the main states at 1280 px", () => sweep(main, DESK));
test("the main states from right to left", () => sweep(main, PHONE, { more: "&dir=rtl" }));
test("the main states from right to left, wide", () => sweep(main, DESK, { more: "&dir=rtl" }));
test("the main states at 200 % zoom", () => sweep(main, { ...DESK, zoom: 2 }));
test("the main states with text of 130 %", () =>
  sweep(main, SMALL, {
    before: `localStorage.setItem("itsyncs-appearance", JSON.stringify({ text: 130 })); dispatchEvent(new StorageEvent("storage", { key: "itsyncs-appearance", newValue: JSON.stringify({ text: 130 }) }))`,
  }));
test("the main states with compact lines and a mouse", () =>
  sweep(main, DESK, {
    target: 36,
    before: `localStorage.clear(); dispatchEvent(new StorageEvent("storage", { key: "itsyncs-appearance", newValue: JSON.stringify({ density: "compact" }) }))`,
  }));

test("what opens, on a phone and on a desk", async () => {
  const found = new Map<string, string[]>();
  for (const look of [PHONE, { ...DESK, dark: true }]) {
    for (const place of OPENED) {
      // A page of its own: one where something waits asks before it goes somewhere else.
      const own = (await demo.browser.page()).page;
      await goTo(own, demo, place, look).catch((e: Error) => {
        throw new Error(`${place.name}: ${e.message}`);
      });
      const problems = [
        ...(await own.run<string[]>(auditCall({ target: 44, contrast: true }))),
        ...(await unnamed(own)),
        ...own.problems,
      ];
      for (const p of problems)
        found.set(p, [...(found.get(p) ?? []), `${place.name} ${look.width}`]);
      await own.send("Page.close").catch(() => undefined);
    }
  }
  report(found);
});

test("every control has a name in the browser's own tree", async () => {
  const found = new Map<string, string[]>();
  await page.look(DESK);
  for (const name of main) {
    await page.open(demo.url(name, "overview"));
    for (const place of PAGES) {
      await page.hash(`#/${place}`);
      for (const p of await unnamed(page))
        found.set(p, [...(found.get(p) ?? []), `${name} / ${place}`]);
    }
  }
  report(found);
});

test("the devices are a real table, whatever its layout", async () => {
  await page.look(DESK);
  await page.open(demo.url("needs", "devices"));
  const roles = await tableRoles(page);
  assert.equal(roles.table, 1);
  assert.equal(roles.columnheader, 4);
  assert.equal(roles.row, 9);
});

test("every theme in light and dark colours the whole page in its own way", async () => {
  const seen = new Map<string, string>();
  for (const set of SET_IDS) {
    for (const dark of [false, true]) {
      await page.look({ ...DESK, dark });
      await page.open(demo.url("needs", "overview"));
      await page.run(setCall(set));
      const colours = await page.run<string>(
        `[getComputedStyle(document.body).backgroundColor, getComputedStyle(document.querySelector("[data-panel]")).backgroundColor, getComputedStyle(document.querySelector("[data-variant=primary]")).backgroundColor].join()`,
      );
      const before = seen.get(colours);
      assert.equal(before, undefined, `${set} ${dark} looks like ${before}`);
      seen.set(colours, `${set} ${dark}`);
    }
  }
  assert.equal(seen.size, 12);
});

test("every theme in light and dark: text 4.5:1, edges and icons 3:1", async () => {
  const found = new Map<string, string[]>();
  for (const set of SET_IDS) {
    for (const dark of [false, true]) {
      await page.look({ ...DESK, dark });
      await page.open(demo.url("needs", "overview"));
      await page.run(setCall(set));
      for (const place of [...PAGES, "conflicts/conflict-1", "devices/d5"]) {
        await page.hash(`#/${place}`);
        const problems = await page.run<string[]>(auditCall({ target: 44, contrast: true }));
        for (const p of problems) {
          found.set(p, [...(found.get(p) ?? []), `${set} ${dark ? "dark" : "light"} / ${place}`]);
        }
      }
    }
  }
  report(found);
});

test("1,000 rows: few are in the page, and the last can be reached", async () => {
  await page.look(DESK);
  for (const place of ["devices", "conflicts", "history"]) {
    await page.open(demo.url("thousand", place));
    await page.until("document.querySelector('[data-windowed]') !== null");
    const rows = await page.run<number>("document.querySelectorAll('[data-windowed] > *').length");
    assert.ok(rows > 5 && rows < 60, `${place}: ${rows}`);
    const last = await page.run<string>(
      `new Promise((ok) => { const box = document.querySelector("[data-windowed]").closest("[data-scroll]") ?? document.scrollingElement;
        let n = 0; const go = () => { box.scrollTop = box.scrollHeight; n += 1; if (n < 12) setTimeout(go, 60); else ok(document.querySelector("[data-windowed] > :last-child").dataset.index); }; go(); })`,
    );
    assert.equal(last, "999", place);
  }
});

test("nothing moves when the page has loaded, when the connection goes, and when a dialog opens", async () => {
  for (const look of [PHONE, DESK]) {
    for (const place of ["overview", "devices", "decisions", "settings"]) {
      await page.look(look);
      await page.open(demo.url("needs", place));
      await page.run(
        `(() => { window.shifts = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.shifts += e.value; }).observe({ type: "layout-shift", buffered: true }); })()`,
      );
      await page.run("window.demoClient.setOnline(false)");
      await page.settle();
      const left = await page.run<number>(
        "document.querySelector('main h1').getBoundingClientRect().left",
      );
      await page.press("k", { ctrl: true });
      const then = await page.run<number>(
        "document.querySelector('main h1').getBoundingClientRect().left",
      );
      await page.press("Escape");
      assert.equal(then, left, `${place}: a dialog moves the page`);
      const shifts = await page.run<number>("window.shifts");
      assert.ok(shifts < 0.01, `${place} ${look.width}: ${shifts}`);
    }
  }
});

test("little moves when the page arrives in place of its shape", async () => {
  const found: string[] = [];
  for (const look of [PHONE, DESK]) {
    for (const place of ["overview", "devices", "vaults", "decisions", "alerts", "settings"]) {
      const own = (await demo.browser.page()).page;
      await own.look(look);
      await own.send("Page.addScriptToEvaluateOnNewDocument", {
        source:
          "window.shifts = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.shifts += e.value; }).observe({ type: 'layout-shift', buffered: true });",
      });
      await own.open(
        `${demo.url("needs", place, "&start=loading").replace("latency=0", "latency=600")}`,
      );
      await own.until(
        "document.querySelector('[role=status] .sr-only, main [data-panel]') !== null",
      );
      await new Promise((r) => setTimeout(r, 1100));
      const shifts = await own.run<number>("window.shifts");
      if (shifts > 0.1) found.push(`${place} ${look.width}: ${shifts.toFixed(3)}`);
      await own.send("Page.close").catch(() => undefined);
    }
  }
  assert.deepEqual(found, []);
});

test("the rules find what is wrong", async () => {
  await page.look(DESK);
  const faults: readonly (readonly [words: RegExp, code: string])[] = [
    [/padding of 10px/, "main.querySelector('[data-panel]').style.padding = '10px'"],
    [/gap of 20px/, "main.querySelector('.grid').style.gap = '20px'"],
    [/radius of 18px/, "main.querySelector('[data-panel]').style.borderRadius = '18px'"],
    [/type of 14px/, "main.querySelector('h1').style.fontSize = '14px'"],
    [/target of/, "main.querySelector('button').style.cssText = 'min-height:20px;height:20px'"],
    [/primary actions/, "main.querySelector('[data-variant=plain]').dataset.variant = 'primary'"],
    [
      /more than 60 characters/,
      "main.querySelector('.measure').style.cssText = 'max-inline-size:none;white-space:nowrap'; main.querySelector('.measure').textContent = 'word '.repeat(30)",
    ],
    [/px from/, "main.querySelector('[data-variant=plain]').dataset.removes = ''"],
    [
      /action columns/,
      "main.querySelector('[data-row-action]').style.marginInlineEnd = '100px'; main.querySelector('[data-row-action]').style.width = '20px'",
    ],
    [/the page is/, "main.querySelector('h1').style.cssText = 'width:3000px'"],
    [/not one h1/, "main.querySelector('h1').remove()"],
    [/used \d+ times/, "main.querySelectorAll('h2').forEach((h) => (h.id = 'same'))"],
    [/no shape or no word/, "main.querySelector('[data-slot=badge] svg').remove()"],
    [
      /text 1\.\d+:1/,
      "main.querySelector('h1').style.color = getComputedStyle(document.body).backgroundColor",
    ],
    [
      /edge 1\.\d+:1/,
      "main.querySelector('[data-variant=plain]').style.borderColor = 'transparent'",
    ],
    [/width moves/, "main.querySelector('h1').style.transition = 'width 200ms'"],
  ];
  for (const [words, code] of faults) {
    await page.open(demo.url("needs", "overview"));
    await page.settle();
    await page.run(`(() => { const main = document.querySelector("main"); ${code}; })()`);
    const found = await page.run<string[]>(auditCall({ target: 44, contrast: true }));
    assert.ok(
      found.some((f) => words.test(f)),
      `${words}: ${found.join("; ")}`,
    );
  }
});

test("forced colours: the mark is in one colour, and what is chosen can be seen", async () => {
  await page.look({ ...DESK, forcedColors: true });
  await page.open(demo.url("needs", "settings"));
  const seen = await page.run<string[]>(
    `[getComputedStyle(document.querySelector("header .logo-own")).display, getComputedStyle(document.querySelector("header .logo-mono")).display, getComputedStyle(document.querySelector("[data-panel]")).borderTopStyle]`,
  );
  assert.deepEqual(seen, ["none", "inline", "solid"]);
  await page.look(DESK);
});

test("the page asks no other site for anything, and its policy refuses nothing of its own", async () => {
  assert.deepEqual(
    page.requests.filter((u) => !u.startsWith("http://127.0.0.1:") && !/^(about|data):/.test(u)),
    [],
  );
  assert.deepEqual(page.problems, []);
});
