/**
 * The accessibility test: it reads a rendered tree and a stylesheet and lists what breaks a rule of
 * DESIGN.md 13. An empty list is a pass.
 */
import { isElement, textOf, type VElement, type VNode, walk } from "../tree.js";
import { backgroundColour, contrast, parseCss, type Rule, type Theme, textColour } from "./css.js";

const NATIVE = new Set(["button", "a", "input", "select", "textarea"]);
const FORM = new Set(["input", "select", "textarea"]);
const HEADING = /^h([1-6])$/;
const ID_REFS = ["aria-labelledby", "aria-describedby", "aria-controls", "for", "popovertarget"];

const has = (node: VElement, name: string): boolean => {
  const value = node.attrs[name];
  return value !== undefined && value !== null && value !== false;
};

function hidden(node: VElement, ancestors: readonly VElement[]): boolean {
  return [...ancestors, node].some((n) => n.attrs["aria-hidden"] === "true" || has(n, "hidden"));
}

/** The words a screen reader says: text outside hidden parts. */
export function spokenText(node: VNode): string {
  if (!isElement(node)) return node;
  if (node.attrs["aria-hidden"] === "true") return "";
  return node.children.map(spokenText).join(" ").replace(/\s+/g, " ").trim();
}

function nameOf(node: VElement, root: VElement): string {
  if (typeof node.attrs["aria-label"] === "string") return node.attrs["aria-label"];
  const by = node.attrs["aria-labelledby"];
  if (typeof by === "string") {
    for (const { node: other } of walk(root)) {
      if (other.attrs.id === by) return spokenText(other);
    }
  }
  if (FORM.has(node.tag)) {
    for (const { node: other } of walk(root)) {
      if (other.tag === "label" && other.attrs.for === node.attrs.id) return spokenText(other);
    }
    return "";
  }
  return spokenText(node);
}

/** Keyboard, names, references, structure. */
export function auditTree(root: VElement): string[] {
  const problems: string[] = [];
  const ids = new Map<string, number>();
  for (const { node } of walk(root)) {
    if (typeof node.attrs.id === "string") {
      ids.set(node.attrs.id, (ids.get(node.attrs.id) ?? 0) + 1);
    }
  }
  for (const [id, times] of ids) {
    if (times > 1) problems.push(`the id "${id}" is used ${times} times`);
  }
  let heading = 0;
  for (const { node, ancestors } of walk(root)) {
    const at = `<${node.tag} class="${node.attrs.class ?? ""}">`;
    if (node.action !== null && !NATIVE.has(node.tag)) {
      problems.push(`${at} has an action but is no native control, so a keyboard can't reach it`);
    }
    if (node.tag === "button" && node.attrs.type !== "button" && node.attrs.type !== "submit") {
      problems.push(`${at} has no type`);
    }
    if (node.tag === "a" && !has(node, "href")) problems.push(`${at} has no address`);
    if (has(node, "disabled")) problems.push(`${at} leaves the tab order, so its reason is lost`);
    if (Number(node.attrs.tabindex ?? 0) > 0) problems.push(`${at} changes the tab order`);
    if (NATIVE.has(node.tag) && nameOf(node, root) === "") problems.push(`${at} has no name`);
    if (NATIVE.has(node.tag) && hidden(node, ancestors)) {
      problems.push(`${at} can be focused and is hidden from screen readers`);
    }
    if (NATIVE.has(node.tag) && ancestors.some((a) => NATIVE.has(a.tag))) {
      problems.push(`${at} is inside another control`);
    }
    if (
      (node.tag === "svg" || node.tag === "img") &&
      node.attrs["aria-hidden"] !== "true" &&
      !has(node, "aria-label") &&
      !has(node, "alt")
    ) {
      problems.push(`${at} has no name and is not hidden`);
    }
    for (const name of ID_REFS) {
      const value = node.attrs[name];
      if (typeof value !== "string") continue;
      for (const id of value.split(" ")) {
        if (!ids.has(id)) problems.push(`${at} names the id "${id}", which is not there`);
      }
    }
    if (node.tag === "dialog") {
      if (nameOf(node, root) === "" || !has(node, "aria-labelledby")) {
        problems.push(`${at} has no name`);
      }
    }
    if (node.tag === "progress" && !has(node, "aria-label")) problems.push(`${at} has no name`);
    if (node.tag === "time" && !has(node, "datetime")) problems.push(`${at} has no exact time`);
    if (node.tag === "th" && !has(node, "scope")) problems.push(`${at} has no scope`);
    if (node.tag === "section" && !has(node, "aria-labelledby")) problems.push(`${at} has no name`);
    if (node.tag === "ul" || node.tag === "ol") {
      for (const child of node.children) {
        if (!isElement(child) || child.tag !== "li") problems.push(`${at} holds more than items`);
      }
    }
    if (node.tag === "summary" && spokenText(node) === "") problems.push(`${at} has no name`);
    if (has(node, "style") || Object.keys(node.attrs).some((a) => a.startsWith("on"))) {
      problems.push(`${at} has an inline style or script`);
    }
    const level = HEADING.exec(node.tag)?.[1];
    if (level !== undefined && !hidden(node, ancestors)) {
      if (heading !== 0 && Number(level) > heading + 1) {
        problems.push(`${at} "${textOf(node)}" skips a heading level`);
      }
      heading = Number(level);
    }
  }
  return problems;
}

/** A state is an icon with a shape, a word and a colour. The word is never left out. */
export function auditStates(root: VElement): string[] {
  const problems: string[] = [];
  for (const { node } of walk(root)) {
    const classes = String(node.attrs.class ?? "").split(" ");
    if (!classes.includes("itsyncs-badge")) continue;
    const icons = [...walk(node)].filter(({ node: n }) => n.tag === "svg");
    if (icons.length === 0) problems.push(`the badge "${textOf(node)}" has no icon`);
    if (!spokenText(node).startsWith("Status: ")) {
      problems.push(`the badge "${textOf(node)}" is not read with its meaning`);
    }
  }
  return problems;
}

/** A dialog puts the first focus on the safe button, and that button removes nothing. */
export function auditDialogs(root: VElement): string[] {
  const problems: string[] = [];
  for (const { node } of walk(root)) {
    if (node.tag !== "dialog") continue;
    const buttons = [...walk(node)].map((w) => w.node).filter((n) => n.tag === "button");
    const first = buttons.filter((b) => has(b, "autofocus"));
    if (buttons.length > 1 && first.length > 1) problems.push("a dialog has two first focuses");
    const safe = first[0] ?? buttons[0];
    if (safe === undefined) {
      problems.push("a dialog has no button");
    } else if (String(safe.attrs.class).includes("danger")) {
      problems.push(`the dialog's first focus is "${textOf(safe)}", which removes something`);
    }
  }
  return problems;
}

/**
 * Text contrast of at least 4.5:1 for every text that is drawn. Icons are not measured: each stands
 * beside a word that says the same.
 */
export function auditContrast(
  root: VElement,
  wrap: readonly VElement[],
  css: string,
  theme: Theme,
): string[] {
  const rules = parseCss(css);
  const problems = new Set<string>();
  const seen = new Map<string, number>();
  const check = (chain: readonly VElement[], text: string): void => {
    // Text for screen readers only is not drawn.
    if (
      chain.some((n) =>
        String(n.attrs.class ?? "")
          .split(" ")
          .includes("itsyncs-sr"),
      )
    )
      return;
    const path = chain.map((n) => `${n.tag}.${n.attrs.class ?? ""}`).join(" ");
    let ratio = seen.get(path);
    if (ratio === undefined) {
      ratio = contrast(textColour(rules, chain, theme), backgroundColour(rules, chain, theme));
      seen.set(path, ratio);
    }
    if (ratio < 4.5)
      problems.add(`${theme}: ${ratio.toFixed(2)}:1 for "${text.slice(0, 40)}" at ${path}`);
  };
  const visit = (node: VElement, chain: readonly VElement[]): void => {
    const here = [...chain, node];
    for (const child of node.children) {
      if (isElement(child)) visit(child, here);
      else check(here, child);
    }
    if (node.tag === "input" && node.attrs.type !== "checkbox") check(here, "field");
  };
  visit(root, wrap);
  return [...problems];
}

const MOVES = ["transition", "animation", "transition-duration", "animation-duration"];
const STILL = "@media (prefers-reduced-motion: reduce)";

/** With reduced motion nothing turns, slides or fades. */
export function auditMotion(css: string): string[] {
  const rules = parseCss(css);
  const still = rules.filter((r) => r.at.includes(STILL));
  const zero = new Set(
    still.flatMap((r) =>
      Object.entries(r.declarations).flatMap(([name, value]) =>
        name.startsWith("--") && /^0m?s$/.test(value) ? [name] : [],
      ),
    ),
  );
  const problems: string[] = [];
  for (const rule of rules) {
    if (rule.at.includes(STILL)) continue;
    for (const name of MOVES) {
      const value = rule.declarations[name];
      if (value === undefined || value === "none") continue;
      const durations = [...value.matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1] as string);
      const off = still.some(
        (s) =>
          s.selector === rule.selector && s.declarations[name.split("-")[0] as string] === "none",
      );
      if (!off && !durations.some((d) => zero.has(d))) {
        problems.push(`${rule.selector} moves with reduced motion (${name}: ${value})`);
      }
      if (/\dm?s\b/.test(value.replace(/var\([^)]*\)/g, ""))) {
        problems.push(`${rule.selector} writes a duration itself (${value})`);
      }
    }
  }
  return problems;
}

const STILL_PARTS = new Set(["transform", "opacity"]);

/** Only what a browser can move without laying the page out again: transform and opacity. */
export function auditMoves(css: string): string[] {
  const problems: string[] = [];
  for (const rule of parseCss(css)) {
    const value = rule.declarations.transition;
    if (value === undefined || value === "none") continue;
    for (const part of value.split(",")) {
      const name = part.trim().split(/\s+/)[0] as string;
      if (!STILL_PARTS.has(name)) problems.push(`${rule.selector} moves ${name}`);
    }
  }
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of text.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)/g)) {
    for (const d of (m[2] as string).matchAll(/([\w-]+)\s*:/g)) {
      if (!STILL_PARTS.has(d[1] as string)) problems.push(`${m[1]} moves ${d[1]}`);
    }
  }
  return problems;
}

/** Focus is visible on every control and is never taken away. Text is never faded. */
export function auditFocus(css: string): string[] {
  const rules = parseCss(css);
  const problems: string[] = [];
  const focus = rules.filter((r) => r.selector.includes(":focus-visible"));
  const draws = (r: Rule): boolean =>
    /\S/.test(r.declarations["box-shadow"] ?? "") || /solid/.test(r.declarations.outline ?? "");
  if (!focus.some(draws)) problems.push("no rule draws a focus ring");
  for (const rule of rules) {
    const outline = rule.declarations.outline;
    if ((outline === "none" || outline === "0") && !draws(rule)) {
      problems.push(`${rule.selector} takes the focus ring away`);
    }
    const opacity = rule.declarations.opacity;
    if (opacity !== undefined && Number(opacity) < 1) problems.push(`${rule.selector} fades text`);
    if (Object.keys(rule.declarations).some((name) => /(^|-)(left|right)$/.test(name))) {
      problems.push(`${rule.selector} uses left or right instead of start or end`);
    }
  }
  return problems;
}

/** Nothing in a page or a stylesheet asks another site for anything. */
export function auditRequests(text: string): string[] {
  const problems: string[] = [];
  for (const pattern of [
    /@import/i,
    /@font-face/i,
    /url\((?!["']?data:)/i,
    /<link\b/i,
    /\ssrc=/i,
  ]) {
    if (pattern.test(text)) problems.push(`${pattern} asks for another file`);
  }
  return problems;
}

/** Every class a tree uses that its stylesheet never names. */
export function unknownClasses(root: VElement, css: string): string[] {
  const known = new Set([...css.matchAll(/\.([a-z][\w-]*)/g)].map((m) => m[1] as string));
  const out = new Set<string>();
  for (const { node } of walk(root)) {
    for (const name of String(node.attrs.class ?? "").split(" ")) {
      if (name !== "" && !known.has(name)) out.add(name);
    }
  }
  return [...out];
}

/** The sets of a theme's variables the tests look at. */
export type DeviceThemeName =
  | "theme-light"
  | "theme-dark"
  | "theme-light theme-contrast"
  | "theme-dark theme-contrast"
  | "theme-light theme-busy"
  | "theme-dark theme-busy";

/** The words a person sees before anything is opened. */
export function visibleText(node: VNode): string {
  if (!isElement(node)) return node.trim();
  const classes = String(node.attrs.class ?? "").split(" ");
  if (classes.includes("itsyncs-sr") || has(node, "popover")) return "";
  const closed = node.tag === "details" && !has(node, "open");
  return node.children
    .filter((child) => !closed || (isElement(child) && child.tag === "summary"))
    .map(visibleText)
    .filter(Boolean)
    .join(" ");
}

/** The narrowest screen, less the space at both sides. */
const NARROWEST = 288;
const WIDTHS = ["width", "min-width", "inline-size", "min-inline-size", "flex-basis"];

/**
 * Nothing asks for more than a screen of 320 px has. A `max-` or a `min(100%, …)` gives way, and so
 * does a rule that only holds where there is room: one for wide containers.
 */
export function auditNarrow(css: string): string[] {
  const problems: string[] = [];
  for (const rule of parseCss(css)) {
    if (rule.at.some((a) => a.includes("min-width"))) continue;
    const bare = (value: string): string => value.replace(/min\([^()]*\)/g, "");
    const check = (name: string, value: string): void => {
      for (const m of bare(value).matchAll(/(\d+(?:\.\d+)?)px/g)) {
        if (Number(m[1]) > NARROWEST) problems.push(`${rule.selector} needs ${m[0]} (${name})`);
      }
    };
    for (const [name, value] of Object.entries(rule.declarations)) {
      if (WIDTHS.includes(name) || name === "grid-template-columns") check(name, value);
    }
  }
  return problems;
}

/** What a stylesheet may not use, because iOS 16.4 or Chromium 124 can't run it. */
const TOO_NEW: readonly (readonly [pattern: RegExp, needs: string])[] = [
  [/@scope\b/, "iOS 17.4"],
  [/@starting-style\b/, "iOS 17.5"],
  [/@position-try\b|position-area|position-anchor|anchor-name|anchor\(/, "iOS 26"],
  [/light-dark\(/, "iOS 17.5"],
  [/text-wrap\s*:/, "iOS 17.4"],
  [/view-transition-(name|class)|::view-transition/, "iOS 18"],
  [/:popover-open|\[popover/, "iOS 17"],
  [/::details-content|interpolate-size|calc-size\(/, "iOS 18.4"],
  [/content-visibility|contain-intrinsic/, "iOS 18"],
  [/field-sizing/, "iOS 26"],
  [/animation-(timeline|range)|scroll-timeline|view-timeline/, "iOS 26"],
  [/transition-behavior|allow-discrete/, "iOS 17.4"],
  [/:user-(valid|invalid)/, "iOS 16.5"],
  [/\blinear\(\s*[\d.]/, "iOS 17.2"],
  [/(oklch|oklab|lch|lab|rgb|hsl)\(\s*from\b/, "iOS 18"],
  [/scrollbar-(gutter|color|width)/, "iOS 18.2"],
  [/@container\s+[^{]*style\(/, "iOS 18"],
  [/\bd?round\(|\bmod\(|\brem\(/, "Chromium 125"],
  [/@function\b|\bif\(|sibling-(index|count)\(|corner-shape/, "no iOS"],
];

/** A rule inside another rule, which iOS 16.4 does not read. */
function nested(css: string): boolean {
  let depth = 0;
  let rules = 0;
  for (const part of css.replace(/"[^"]*"/g, "").split(/([{}])/)) {
    const head = part.trim();
    if (part === "{") depth += 1;
    else if (part === "}") {
      depth -= 1;
      if (depth === 0) rules = 0;
    } else if (depth > 0 && rules > 0 && /[.#&:[\w-][^;]*$/.test(head) && /&/.test(head))
      return true;
    else if (head !== "" && !head.startsWith("@")) rules += 1;
  }
  return false;
}

/** The smallest checker for a stylesheet that must run in iOS 16.4 and in Obsidian 1.7. */
export function auditOldBrowsers(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const problems = TOO_NEW.flatMap(([pattern, needs]) => {
    const found = pattern.exec(text);
    return found === null ? [] : [`"${found[0].trim()}" needs ${needs}`];
  });
  if (nested(text)) problems.push("a nested rule needs iOS 16.5");
  // A colour that mixes has a plain one before it, and stands where it is understood.
  for (const rule of parseCss(css)) {
    const mixes = Object.values(rule.declarations).some((v) => v.includes("color-mix("));
    if (!mixes) continue;
    if (!rule.at.some((a) => a.startsWith("@supports"))) {
      problems.push(`${rule.selector} mixes colours with no plain colour before`);
    }
  }
  return problems;
}

/** Every rule stands under the one class, so nothing of ours reaches an element of the host. */
export function auditScope(css: string, root: string, allowed: readonly string[] = []): string[] {
  const under = new RegExp(`^(.is-mobile )?.${root}(?![w-])`);
  return parseCss(css)
    .map((rule) => rule.selector)
    .filter((selector) => !under.test(selector) && !allowed.includes(selector));
}

/** Space comes from the scale's five steps, and sizes are steps of four. */
export function auditGrid(css: string, steps: readonly string[]): string[] {
  const problems: string[] = [];
  for (const rule of parseCss(css)) {
    // Text for screen readers only is not drawn.
    if (rule.selector.endsWith("-sr")) continue;
    for (const [name, value] of Object.entries(rule.declarations)) {
      if (/^(gap|row-gap|column-gap|margin.*|padding.*)$/.test(name)) {
        const rest = value
          .replace(/var\(([\w-]+)\)/g, (all, v: string) => (steps.includes(v) ? "" : all))
          .replace(/calc|auto|[()+*\s]|-1|\b0\b/g, "");
        // The width of the action column and of an icon are no space of their own.
        if (rest.replace(/var--itsyncs-act/g, "") !== "") {
          problems.push(`${rule.selector} ${name}: ${value}`);
        }
      }
      if (/^(min-|max-)?(width|height)$/.test(name)) {
        for (const m of value.matchAll(/(\d+(?:\.\d+)?)px/g)) {
          if (Number(m[1]) % 4 !== 0) problems.push(`${rule.selector} ${name}: ${value}`);
        }
      }
    }
  }
  return problems;
}
