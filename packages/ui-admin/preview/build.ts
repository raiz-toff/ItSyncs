/**
 * Builds the preview page: every component of both surfaces in every state, light beside dark, at
 * full width or at 320 px. One HTML file with its styles inside, no script, and no request to any
 * other file or site. Open it with a double click.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCT_NAME } from "@obsidockd/protocol";
import { escapeHtml, h, prefixIds, toHtml, type VElement } from "@obsidockd/ui";
import { deviceScenes, type Scene } from "@obsidockd/ui/testing";
import { bundle, scriptHash } from "./bundle.js";
import { adminScenes } from "./scenes.js";

const css = (specifier: string): string =>
  readFileSync(fileURLToPath(import.meta.resolve(specifier)), "utf8");

/** The two stylesheets share class names, so each applies only inside its own surface. */
const scoped = (surface: string, text: string): string => `@scope (.${surface}) {\n${text}\n}`;

const PAGE_CSS = `
:root { color-scheme: light dark; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
body { margin: 0; padding: 16px; background: Canvas; color: CanvasText; }
.preview-bar { position: sticky; inset-block-start: 0; z-index: 9; display: flex; flex-wrap: wrap; gap: 8px 24px; padding: 8px 0; background: Canvas; border-block-end: 1px solid CanvasText; }
.preview-bar fieldset { display: flex; flex-wrap: wrap; gap: 4px 12px; border: 0; margin: 0; padding: 0; }
.preview-bar legend { float: inline-start; padding: 0; margin-inline-end: 8px; font-weight: 700; }
.preview-bar label { min-height: 24px; }
.preview-nav { columns: 220px; }
.preview-scene { margin-block: 16px; scroll-margin-block-start: 80px; }
.preview-scene > h3 { font-size: 15px; margin: 0 0 4px; }
.preview-pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr)); gap: 12px; align-items: start; }
.preview-frame { min-width: 0; padding: 12px; border: 1px solid GrayText; border-radius: 8px; }
.preview-frame.is-flush { padding: 0; overflow: clip; }
.preview-frame[data-theme="light"] { color-scheme: light; }
.preview-frame[data-theme="dark"] { color-scheme: dark; }
.preview-admin { background: var(--ui-bg); }
.preview-frame dialog { position: static; display: block; margin: 0; }
body:has(#width-narrow:checked) .preview-pair { grid-template-columns: repeat(auto-fit, 320px); }
body:has(#width-narrow:checked) .preview-frame { box-sizing: border-box; width: 320px; padding-inline: 0; border-inline: 0; border-radius: 0; outline: 1px solid GrayText; }
body:has(#text-large:checked) .preview-device { --font-ui-smaller: 24px !important; --font-ui-small: 26px !important; --font-ui-medium: 30px !important; --font-ui-large: 40px !important; font-size: 26px; }
html:has(#text-large:checked) { font-size: 200%; }
body:has(#dir-rtl:checked) .preview-frame { direction: rtl; }
.preview-frame.is-modal { background: var(--background-primary); }
body:has(#theme-light:checked) .preview-frame[data-theme="dark"], body:has(#theme-dark:checked) .preview-frame[data-theme="light"] { display: none; }
`;

type Surface = "device" | "admin";

/** What Obsidian shows in a window or the settings tab stands on the primary background. */
const MODAL = ["itsyncs-conflict", "vertical-tab-content", "modal"];

/** Look-alikes of Obsidian's own controls do not stand under our class. */
const NATIVE_LOOK = ["modal", "vertical-tab-content", "menu", "notice", "view-header"];

let frames = 0;

function frame(tree: VElement, surface: Surface, theme: "light" | "dark"): string {
  frames += 1;
  const opened = tree.tag === "dialog" ? { ...tree, attrs: { ...tree.attrs, open: true } } : tree;
  const calm: VElement = {
    ...prefixIds(opened, `f${frames}-`),
  };
  const modal = MODAL.some((name) => String(tree.attrs.class).includes(name)) ? " is-modal" : "";
  const look = surface === "device" ? ` theme-${theme}${modal}` : "";
  return `<div class="preview-frame preview-${surface}${look}${tree.attrs.class === "itsyncs-page" ? " is-flush" : ""}" data-theme="${theme}">${toHtml(
    NATIVE_LOOK.some((name) => String(tree.attrs.class ?? "").includes(name))
      ? calm
      : h("div", { class: "itsyncs-root" }, calm),
  ).replaceAll(" autofocus", "")}</div>`;
}

function section(title: string, surface: Surface, scenes: readonly Scene[]): string {
  const names = [...new Set(scenes.map((s) => s.component))];
  const id = (name: string): string => `${surface}-${name.toLowerCase().replace(/[^a-z]+/g, "-")}`;
  const nav = names
    .map((name) => {
      const n = scenes.filter((s) => s.component === name).length;
      return `<li><a href="#${id(name)}">${escapeHtml(name)} (${n})</a></li>`;
    })
    .join("");
  const body = names
    .map((name) => {
      const list = scenes
        .filter((s) => s.component === name)
        .map(
          (s) =>
            `<article class="preview-scene"><h3>${escapeHtml(`${name}: ${s.state}`)}</h3><div class="preview-pair">${frame(s.tree, surface, "light")}${frame(s.tree, surface, "dark")}</div></article>`,
        )
        .join("\n");
      return `<section id="${id(name)}"><h2>${escapeHtml(name)}</h2>${list}</section>`;
    })
    .join("\n");
  return `<h1>${escapeHtml(title)}</h1><nav aria-label="${escapeHtml(title)}"><ul class="preview-nav">${nav}</ul></nav>${body}`;
}

const radio = (name: string, value: string, label: string, checked: boolean): string =>
  `<label><input type="radio" name="${name}" id="${name}-${value}"${checked ? " checked" : ""}> ${label}</label>`;

/** The invented theme sets, each switched on by its button above. */
function themeSets(text: string): string {
  return ["contrast", "busy"].reduce(
    (out, name) =>
      out.replaceAll(
        new RegExp(`\\.theme-(light|dark)\\.theme-${name}`, "g"),
        `body:has(#set-${name}:checked) .theme-$1`,
      ),
    text,
  );
}

export function previewPage(): string {
  const device = deviceScenes();
  const admin = adminScenes();
  const tokens = css("@obsidockd/ui-admin/styles/tokens.css");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${PRODUCT_NAME} screens: preview</title>
<style>${PAGE_CSS}</style>
<style>${tokens}</style>
<style>${css("@obsidockd/ui/styles/obsidian-stand-in.css")}</style>
<style>${themeSets(css("@obsidockd/ui/styles/obsidian-themes.css"))}</style>
<style>${scoped("preview-device", css("@obsidockd/ui/styles/device.css"))}</style>
<style>${scoped("preview-admin", css("@obsidockd/ui-admin/styles/admin.css"))}</style>
</head>
<body>
<p>Invented data. The buttons do nothing here. Obsidian's colours are the values of its default theme, from its documentation. The QR code is a stand-in. ${device.length + admin.length} states.</p>
<form class="preview-bar">
<fieldset><legend>Width</legend>${radio("width", "full", "Full", true)}${radio("width", "narrow", "320 px", false)}</fieldset>
<fieldset><legend>Theme</legend>${radio("theme", "both", "Both", true)}${radio("theme", "light", "Light", false)}${radio("theme", "dark", "Dark", false)}</fieldset>
<fieldset><legend>Text</legend>${radio("text", "normal", "100%", true)}${radio("text", "large", "200%", false)}</fieldset>
<fieldset><legend>Direction</legend>${radio("dir", "ltr", "Left to right", true)}${radio("dir", "rtl", "Right to left", false)}</fieldset>
<fieldset><legend>Obsidian theme</legend>${radio("set", "default", "Default", true)}${radio("set", "contrast", "High contrast", false)}${radio("set", "busy", "A busy community theme", false)}</fieldset>
</form>
<main>
${section("The device (Obsidian plugin)", "device", device)}
${section("The server (web pages)", "admin", admin)}
</main>
</body>
</html>
`;
}

const TOUR_CSS = `
:root { font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: var(--ui-bg); color: var(--ui-text); }
body { margin: 0; display: grid; grid-template-columns: 264px minmax(0, 1fr); min-height: 100vh; }
.tour-side { display: flex; flex-direction: column; gap: 20px; padding: 20px 16px; border-inline-end: 1px solid var(--ui-border); background: var(--ui-surface); }
.tour-side h1 { margin: 0; font-size: 17px; }
.tour-side p { margin: 0; color: var(--ui-text-muted); }
.tour-side nav { display: grid; gap: 2px; }
.tour-side button, .tour-side select { font: inherit; color: inherit; min-height: 36px; padding: 4px 12px; border: 1px solid var(--ui-border-strong); border-radius: 4px; background: var(--ui-surface); }
.tour-side nav button { text-align: start; border-color: transparent; }
.tour-side nav button[aria-current] { background: var(--ui-accent-soft); font-weight: 500; }
.tour-side button:focus-visible, .tour-side select:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: 2px; }
#world { display: grid; gap: 6px; margin-block-start: 6px; }
.tour-main { display: grid; align-content: start; justify-items: center; padding: 24px; min-width: 0; }
.tour-head { width: 100%; max-width: 1080px; margin-block-end: 20px; }
.tour-head h2 { margin: 0; font-size: 24px; line-height: 1.25; }
.tour-head p { margin: 4px 0 0; color: var(--ui-text-muted); }
#stage { width: 100%; display: grid; justify-items: center; }
.tour-device { box-sizing: border-box; overflow: clip; border: 1px solid var(--ui-border-strong); }
.tour-inner { height: 100%; }
.tour-frame { display: flex; flex-direction: column; height: 100%; }
.tour-phone { width: min(100%, 390px); height: 720px; border-radius: 28px; }
.tour-desktop { width: min(100%, 420px); height: 720px; border-radius: 8px; }
.tour-desktop:has(.tour-modal) { width: min(100%, 720px); background: var(--background-primary); }
.tour-body { flex: 1; overflow-y: auto; padding: 16px; min-height: 0; }
.tour-phone .tour-body { padding-block-start: 32px; }
.tour-notice { padding: 0 12px; }
.tour-notice:not(:empty) { padding-block-start: 12px; }
.tour-body > .itsyncs-root { height: 100%; }
.tour-body > dialog { position: static; width: 100% !important; box-sizing: border-box; border: 0 !important; }
.tour-menu { border: 0; padding: 0; background: none; }
.tour-bar { display: flex; justify-content: flex-end; padding: 2px 8px; border-block-start: 1px solid var(--background-modifier-border); }
.tour-bar:empty { display: none; }
.tour-admin { width: 100%; max-width: 1080px; overflow: clip; border: 1px solid var(--ui-border); border-radius: 8px; background: var(--ui-bg); }
.tour-admin .itsyncs-page { min-height: 720px; }
@media (max-width: 860px) {
  body { grid-template-columns: minmax(0, 1fr); }
  .tour-side { border-inline-end: 0; border-block-end: 1px solid var(--ui-border); gap: 12px; }
  .tour-main { padding: 12px; }
}
`;

/** The tour: the real screens with the fake sources, in one file that runs by itself. */
export function tourPage(): string {
  const { importMap, start } = bundle(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "tour/tour.js"),
  );
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src ${scriptHash(importMap)} ${scriptHash(start)} data:">
<title>${PRODUCT_NAME} screens: tour</title>
<style>${css("@obsidockd/ui-admin/styles/tokens.css")}</style>
<style>${TOUR_CSS}</style>
<style>${css("@obsidockd/ui/styles/obsidian-stand-in.css")}</style>
<style>${css("@obsidockd/ui/styles/obsidian-themes.css")}</style>
<style>${scoped("preview-device", css("@obsidockd/ui/styles/device.css"))}</style>
<style>${scoped("preview-admin", css("@obsidockd/ui-admin/styles/admin.css"))}</style>
</head>
<body>
<aside class="tour-side">
<h1>${PRODUCT_NAME} tour</h1>
<nav id="journeys" aria-label="Journeys"></nav>
<p>Taps in this journey: <strong id="taps">0</strong></p>
<div id="world-box" hidden><p>What happens around it</p><div id="world"></div></div>
<label>Theme <select id="theme"></select></label>
<button type="button" id="again">Start again</button>
<p>Invented data. Obsidian's colours are stand-ins. The QR code is not a real one.</p>
</aside>
<main class="tour-main">
<div class="tour-head"><h2 id="title"></h2><p id="lead"></p><p id="numbers"></p></div>
<div id="stage"></div>
</main>
<script type="importmap">${importMap}</script>
<script type="module">${start}</script>
</body>
</html>
`;
}

export function writePreview(): readonly string[] {
  const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../preview-page");
  mkdirSync(out, { recursive: true });
  const pages = [
    ["index.html", previewPage()],
    ["tour.html", tourPage()],
  ] as const;
  return pages.map(([name, text]) => {
    const file = path.join(out, name);
    writeFileSync(file, text);
    return file;
  });
}
