/** The built page: what it loads, what it may load, how it moves, and what it is made of. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { evaluateLicence } from "@obsidockd/repo-checks";
import { auditMoves } from "@obsidockd/ui/testing";
import { pageHtml } from "../build/build.js";
import { CSP, HEADERS } from "../build/policy.js";
import { candidates, plainCss } from "../build/styles.js";

const read = (file: string): string =>
  readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");

test("the page has no inline script or style, and every address is relative", () => {
  const html = pageHtml("ItSyncs");
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/);
  assert.doesNotMatch(html, /<style|\sstyle=|\son\w+=/);
  for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) assert.match(m[1] as string, /^\.\//);
  assert.ok(html.indexOf("theme.js") < html.indexOf("app.css"), "the look comes before the styles");
});

test("the policy allows only the page's own files", () => {
  assert.doesNotMatch(CSP, /unsafe|\*|https?:/);
  assert.match(CSP, /default-src 'none'/);
  assert.match(CSP, /script-src 'self'(;|$)/);
  assert.match(CSP, /style-src 'self'(;|$)/);
  assert.match(HEADERS["content-security-policy"] ?? "", /frame-ancestors 'none'/);
});

test("the stylesheet asks for nothing, and only opacity and transform move", async () => {
  const css = await plainCss();
  assert.doesNotMatch(css, /@import|@font-face|url\(/);
  assert.deepEqual(auditMoves(css), []);
  for (const m of css.matchAll(/--ui-duration-\w+: (\d+)ms/g)) {
    assert.ok(Number(m[1]) === 0 || (Number(m[1]) >= 150 && Number(m[1]) <= 250), m[0]);
  }
  for (const m of css.matchAll(/(?:transition-duration|--tw-duration): (\d+)ms/g)) {
    assert.ok(Number(m[1]) >= 150 && Number(m[1]) <= 250, m[0]);
  }
  for (const name of ["fast", "base", "slow"]) {
    assert.equal(
      css.split(`--ui-duration-${name}: 0ms`).length,
      3,
      "twice: by the system and by choice",
    );
  }
});

test("a class names a token: no colour, no other space, no shadow of Tailwind's own", async () => {
  const css = await plainCss();
  for (const colour of ["red-500", "slate-100", "blue-600"]) assert.ok(!css.includes(colour));
  // The compiler's own empty values stand at the end, with its properties.
  const utilities = css.slice(css.indexOf("@layer utilities {"), css.indexOf("@property"));
  assert.ok(utilities.length > 10_000);
  assert.doesNotMatch(
    utilities,
    /#[0-9a-f]{3,8}\b|\brgb\(|\bhsl\(|\boklch\(/i,
    "a colour that is no token",
  );
  for (const c of candidates()) {
    assert.doesNotMatch(
      c,
      /^(?:\w+:)*(?:p[xytrbse]?|m[xytrbse]?|gap(?:-[xy])?)-(?:5|6|7|9|10|12)$/,
      c,
    );
    assert.doesNotMatch(c, /^(?:\w+:)*(?:p|m|gap)[xytrbse]?-\[/, c);
    assert.doesNotMatch(
      c,
      /^(?:\w+:)*(?:p[lr]|m[lr]|left|right|text-left|text-right|rounded-[lr])-/,
      `${c} is not mirrored`,
    );
  }
});

test("every package the page is built from or with has a licence of the repo's list, and one version", () => {
  const lock = JSON.parse(
    readFileSync(new URL("../../../../package-lock.json", import.meta.url), "utf8"),
  ) as {
    packages: Record<
      string,
      {
        license?: string;
        link?: boolean;
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      }
    >;
  };
  const own = JSON.parse(read("package.json")) as Record<
    "dependencies" | "devDependencies",
    Record<string, string>
  >;
  for (const [name, version] of Object.entries({ ...own.dependencies, ...own.devDependencies })) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name} is pinned`);
  }
  const queue = ["packages/admin-web"];
  const seen = new Set<string>(queue);
  const bad: string[] = [];
  let checked = 0;
  while (queue.length > 0) {
    const key = queue.pop() as string;
    const entry = lock.packages[key];
    if (entry === undefined) continue;
    const dev = key === "packages/admin-web" ? own.devDependencies : {};
    for (const name of Object.keys({
      ...entry.dependencies,
      ...entry.optionalDependencies,
      ...dev,
    })) {
      const found = [`${key}/node_modules/${name}`, `node_modules/${name}`].find(
        (k) => k in lock.packages,
      );
      if (found === undefined || seen.has(found)) continue;
      seen.add(found);
      const dep = lock.packages[found];
      if (dep?.link === true) continue;
      checked += 1;
      const r = evaluateLicence(dep?.license);
      if (!r.ok) bad.push(`${name}: ${r.reason}`);
      queue.push(found);
    }
  }
  assert.ok(checked > 80, String(checked));
  assert.deepEqual(bad, []);
});

test("the demo and its data are not in the page for the server", () => {
  assert.doesNotMatch(read("src/main.tsx"), /demo|fake/i);
  for (const file of ["src/app.tsx", "src/start.tsx", "src/data/http.ts"]) {
    assert.doesNotMatch(read(file), /\.\.\/demo|ui\/testing|ui-admin\/testing/);
  }
});
