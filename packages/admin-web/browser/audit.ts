/**
 * What is read in the page itself: the rules of structure, of touch, of reading and of contrast, over
 * what is really drawn. Each problem is a line of words. The functions run in the page, so they use
 * nothing from outside.
 */

export interface AuditOptions {
  /** The smallest side of what can be pressed. */
  readonly target: number;
  readonly contrast: boolean;
}

export function audit(options: AuditOptions): string[] {
  const STEPS = [0, 4, 8, 12, 16, 24, 32];
  const FONTS = [12, 13, 15, 17, 20, 24, 30];
  const PRESSED =
    "button, a[href], [role=radio], [role=switch], [role=menuitem], [role=slider], input:not([type=hidden])";
  const problems = new Set<string>();
  const root = parseFloat(getComputedStyle(document.documentElement).fontSize) / 16;

  const seen = (e: Element): boolean => {
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(e);
    return s.visibility !== "hidden" && s.opacity !== "0" && e.closest(".sr-only") === null;
  };
  /** The part of it that is not scrolled away. */
  const shown = (e: Element): DOMRect => {
    const r = e.getBoundingClientRect();
    let [x1, y1, x2, y2] = [r.left, r.top, r.right, r.bottom];
    for (
      let box = e.parentElement?.closest("[data-scroll]") ?? null;
      box !== null;
      box = box.parentElement?.closest("[data-scroll]") ?? null
    ) {
      const b = box.getBoundingClientRect();
      [x1, y1, x2, y2] = [
        Math.max(x1, b.left),
        Math.max(y1, b.top),
        Math.min(x2, b.right),
        Math.min(y2, b.bottom),
      ];
    }
    return new DOMRect(x1, y1, Math.max(0, x2 - x1), Math.max(0, y2 - y1));
  };
  const nameOf = (e: Element): string => {
    const words = (e.getAttribute("aria-label") ?? e.textContent ?? "").trim().slice(0, 40);
    return `<${e.tagName.toLowerCase()}> "${words}"`;
  };
  const layers = [...document.querySelectorAll("[role=dialog],[role=alertdialog]")].filter(
    (e) => e.getAttribute("data-state") !== "closed",
  );
  const top: Element = layers.at(-1) ?? document.querySelector("main") ?? document.body;
  const all = [...document.body.querySelectorAll<HTMLElement>("*")].filter(
    (e) => e.closest("svg") === null && e.tagName !== "SCRIPT" && e.tagName !== "STYLE",
  );

  // Three levels deep at most: the page, what opens from it, and one question.
  if (layers.length > 2) problems.add(`${layers.length} things are open over the page`);

  for (const e of all) {
    if (!seen(e)) continue;
    const s = getComputedStyle(e);
    const classes = e.getAttribute("class") ?? "";
    // The 4 px grid with five steps
    if (!["SELECT", "OPTION", "OL"].includes(e.tagName)) {
      const sides = ["Top", "Bottom", "InlineStart", "InlineEnd"] as const;
      for (const side of sides) {
        const pad = parseFloat(s[`padding${side}` as "paddingTop"]);
        if (!STEPS.includes(pad)) problems.add(`padding of ${pad}px: ${nameOf(e)}`);
        if (/\bm[a-z]?-auto/.test(classes) || e.tagName === "BODY") continue;
        const margin = Math.abs(parseFloat(s[`margin${side}` as "marginTop"]));
        if (!STEPS.includes(margin)) problems.add(`margin of ${margin}px: ${nameOf(e)}`);
      }
      for (const gap of [s.rowGap, s.columnGap]) {
        const px = gap === "normal" ? 0 : parseFloat(gap);
        if (px !== 1 && !STEPS.includes(px)) problems.add(`gap of ${gap}: ${nameOf(e)}`);
      }
    }
    // Four precision radii (4, 6, 8, 12), and pill/round shapes
    for (const corner of ["borderTopLeftRadius", "borderBottomRightRadius"] as const) {
      const px = parseFloat(s[corner]);
      if (![0, 4, 6, 8, 12].includes(px) && px < 500)
        problems.add(`radius of ${s[corner]}: ${nameOf(e)}`);
    }
    // The steps of the type
    const ownText = [...e.childNodes].some(
      (n) => n.nodeType === 3 && (n.textContent ?? "").trim() !== "",
    );
    if (ownText && e.closest("select") === null) {
      const px = Math.round((parseFloat(s.fontSize) / root) * 100) / 100;
      if (!FONTS.includes(px)) problems.add(`type of ${px}px: ${nameOf(e)}`);
    }
    // Only opacity and transform move
    if (
      s.transitionDuration !== "0s" &&
      !/^(transform|opacity|, |none|translate|scale)+/.test(s.transitionProperty)
    ) {
      problems.add(`${s.transitionProperty} moves: ${nameOf(e)}`);
    }
    // Nothing stands outside the page
    const r = e.getBoundingClientRect();
    if ((r.right > innerWidth + 1 || r.left < -1) && s.position !== "fixed") {
      const clipped = e.parentElement?.closest(".overflow-hidden, .truncate, [data-logo]") ?? null;
      if (clipped === null) problems.add(`outside the page: ${nameOf(e)}`);
    }
    // What is cut off can be read another way
    if (s.textOverflow === "ellipsis" && e.scrollWidth > e.clientWidth + 1) {
      const hidden = e.closest("[aria-hidden=true]") !== null;
      if (e.title === "" && !hidden && e.closest("[cmdk-item]") === null) {
        problems.add(`cut off with no whole text: ${nameOf(e)}`);
      }
    }
  }
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) {
    problems.add(`the page is ${document.documentElement.scrollWidth}px wide`);
  }

  // What can be pressed
  for (const e of document.querySelectorAll<HTMLElement>(PRESSED)) {
    if (
      !seen(e) ||
      e.closest("[aria-hidden=true]") !== null ||
      e.closest("select, label[for=demo-scene]") !== null
    )
      continue;
    let r = e.getBoundingClientRect();
    const after = getComputedStyle(e, "::after");
    if (after.content !== "none" && after.position === "absolute") {
      let host: Element = e;
      while (getComputedStyle(host).position === "static" && host.parentElement !== null) {
        host = host.parentElement;
      }
      const box = host.getBoundingClientRect();
      const grow = -parseFloat(after.top) || 0;
      r = new DOMRect(box.x - grow, box.y - grow, box.width + 2 * grow, box.height + 2 * grow);
    }
    if (e.getAttribute("role") === "checkbox" || e.id !== "") {
      const label = document.querySelector(`label[for="${CSS.escape(e.id)}"]`);
      if (label !== null && e.tagName === "BUTTON") {
        const l = label.getBoundingClientRect();
        r = new DOMRect(
          Math.min(r.x, l.x),
          Math.min(r.y, l.y),
          r.width + l.width,
          Math.max(r.height, l.height),
        );
      }
    }
    if (r.width < options.target - 0.5 || r.height < options.target - 0.5) {
      problems.add(`target of ${Math.round(r.width)} × ${Math.round(r.height)}: ${nameOf(e)}`);
    }
  }

  // Lines of at most 60 characters
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    const text = n.textContent ?? "";
    const host = n.parentElement;
    if (text.trim().length <= 60 || host === null || !seen(host)) continue;
    if (
      host.closest(
        "code, kbd, .truncate, span[dir=ltr], [data-diff], svg, noscript, script, style",
      ) !== null
    )
      continue;
    const range = document.createRange();
    let line = 0;
    let y = Number.NaN;
    for (let i = 0; i < text.length; i += 1) {
      range.setStart(n, i);
      range.setEnd(n, i + 1);
      const rect = range.getClientRects()[0];
      if (rect === undefined || rect.width === 0) continue;
      if (Math.abs(rect.top - y) > 4 || Number.isNaN(y)) {
        y = rect.top;
        line = 0;
      }
      line += 1;
      if (line > 60) {
        problems.add(`a line of more than 60 characters: "${text.slice(0, 50)}"`);
        break;
      }
    }
  }

  // One primary action
  const primary = [...top.querySelectorAll("[data-variant=primary]")].filter(seen);
  if (primary.length > 1)
    problems.add(`${primary.length} primary actions: ${primary.map(nameOf).join(", ")}`);

  // One action column
  for (const list of document.querySelectorAll("main ul, main ol, main table, [role=dialog] ul")) {
    const edges = new Set(
      [...list.querySelectorAll("[data-row-action]")]
        .filter((e) => seen(e) && e.closest("ul, ol, table") === list)
        .map((e) => Math.round(e.getBoundingClientRect().right)),
    );
    const ends = new Set(
      [...list.querySelectorAll("[data-row-action]")]
        .filter((e) => seen(e) && e.closest("ul, ol, table") === list)
        .map((e) => Math.round(e.getBoundingClientRect().left)),
    );
    if (Math.min(edges.size, ends.size) > 1) {
      problems.add(`${edges.size} action columns in ${nameOf(list)}`);
    }
  }

  // What removes something never stands beside the safe choice
  for (const e of document.querySelectorAll<HTMLElement>(
    "[data-variant=destructive], [data-removes]",
  )) {
    if (!seen(e)) continue;
    const layer =
      e.closest("[role=dialog],[role=alertdialog],[role=menu]") ?? document.querySelector("main");
    const a = shown(e);
    if (a.height < 1) continue;
    for (const other of layer?.querySelectorAll("button, [role=menuitem], a[href]") ?? []) {
      if (other === e || !seen(other)) continue;
      const b = shown(other);
      if (b.height < 1) continue;
      const dx = Math.max(a.left - b.right, b.left - a.right, 0);
      const dy = Math.max(a.top - b.bottom, b.top - a.bottom, 0);
      if (Math.hypot(dx, dy) < 31.5) {
        problems.add(`${nameOf(e)} is ${Math.round(Math.hypot(dx, dy))}px from ${nameOf(other)}`);
      }
    }
  }

  // Headings, names that are used once
  const heads = [...document.querySelectorAll("main h1, main h2, main h3, main h4")].filter(
    (h) => h.closest("[role=dialog]") === null,
  );
  if (heads.filter((h) => h.tagName === "H1").length !== 1) problems.add("not one h1");
  let level = 0;
  for (const h of heads) {
    const now = Number(h.tagName[1]);
    // The message while sync is paused stands before the title of the page.
    if (level !== 0 && now > level + 1) problems.add(`a heading level is left out: ${nameOf(h)}`);
    level = now;
  }
  const ids = new Map<string, number>();
  for (const e of document.querySelectorAll("[id]")) ids.set(e.id, (ids.get(e.id) ?? 0) + 1);
  for (const [id, times] of ids) if (times > 1) problems.add(`the id ${id} is used ${times} times`);
  for (const e of document.querySelectorAll("[aria-labelledby],[aria-describedby]")) {
    for (const name of ["aria-labelledby", "aria-describedby"]) {
      for (const id of (e.getAttribute(name) ?? "").split(" ").filter(Boolean)) {
        if (document.getElementById(id) === null)
          problems.add(`${name} names ${id}, which is not there`);
      }
    }
  }
  for (const badge of document.querySelectorAll("[data-slot=badge]")) {
    if (badge.querySelector("svg") === null || !(badge.textContent ?? "").startsWith("Status: ")) {
      problems.add(`a state with no shape or no word: ${nameOf(badge)}`);
    }
  }

  if (options.contrast) {
    type Rgba = [number, number, number, number];
    const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const cache = new Map<string, Rgba>();
    const rgba = (colour: string): Rgba => {
      const known = cache.get(colour);
      if (known !== undefined) return known;
      if (canvas === null) return [0, 0, 0, 0];
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = colour;
      canvas.fillRect(0, 0, 1, 1);
      const d = canvas.getImageData(0, 0, 1, 1).data;
      const out: Rgba = [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0, (d[3] ?? 0) / 255];
      cache.set(colour, out);
      return out;
    };
    const over = (a: Rgba, b: Rgba): Rgba => [
      a[0] * a[3] + b[0] * (1 - a[3]),
      a[1] * a[3] + b[1] * (1 - a[3]),
      a[2] * a[3] + b[2] * (1 - a[3]),
      1,
    ];
    const behind = (e: Element | null): Rgba => {
      if (e === null) return rgba(getComputedStyle(document.body).backgroundColor);
      const c = rgba(getComputedStyle(e).backgroundColor);
      return c[3] === 1 ? c : over(c, behind(e.parentElement));
    };
    const light = (c: Rgba): number => {
      const [r, g, b] = [c[0], c[1], c[2]].map((v) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      }) as [number, number, number];
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a: Rgba, b: Rgba): number => {
      const [x, y] = [light(a), light(b)];
      return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
    };
    for (const e of all) {
      if (!seen(e) || e.closest("[aria-disabled=true]") !== null) continue;
      const s = getComputedStyle(e);
      const ownText = [...e.childNodes].some(
        (n) => n.nodeType === 3 && (n.textContent ?? "").trim() !== "",
      );
      if (ownText || e.tagName === "INPUT") {
        const bg = behind(e);
        const value = ratio(over(rgba(s.color), bg), bg);
        if (value < 4.5) problems.add(`text ${value.toFixed(2)}:1: ${nameOf(e)}`);
      }
      const edged =
        !e.matches("[cmdk-input]") &&
        e.matches(
          "input, [role=checkbox], [role=switch] > span, [data-slot=button][data-variant=plain]",
        );
      if (edged) {
        // A search field has its edge around its icon as well.
        const box = e.matches("input[type=search]") ? (e.closest("label") ?? e) : e;
        const bg = behind(box.parentElement);
        const edge = over(rgba(getComputedStyle(box).borderTopColor), bg);
        const fill = over(rgba(s.backgroundColor), bg);
        const value = Math.max(ratio(edge, bg), ratio(fill, bg));
        if (value < 3) problems.add(`edge ${value.toFixed(2)}:1: ${nameOf(e)}`);
      }
    }
    for (const icon of document.querySelectorAll("svg[data-icon]")) {
      if (!seen(icon) || icon.closest("[aria-disabled=true], button:disabled") !== null) continue;
      const bg = behind(icon.parentElement);
      const value = ratio(over(rgba(getComputedStyle(icon).color), bg), bg);
      if (value < 3) problems.add(`icon ${value.toFixed(2)}:1: ${icon.getAttribute("data-icon")}`);
    }
  }
  return [...problems];
}

/** The text of a call of `audit` in a page. */
export const auditCall = (options: AuditOptions): string =>
  `(${audit.toString()})(${JSON.stringify(options)})`;
