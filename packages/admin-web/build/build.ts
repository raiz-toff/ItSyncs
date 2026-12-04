/**
 * Builds the page into `dist/web` (for the server) and the demo with invented data into `dist/demo`
 * (the same page, and one file that opens with a double click). Every path is relative, so the page
 * works under any path behind a proxy. Run `npm run build` first: this reads the compiled files.
 */
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";
import { CSP, HEADERS } from "./policy.js";
import { smallCss, TARGET } from "./styles.js";

const at = (file: string): string => fileURLToPath(new URL(`../../${file}`, import.meta.url));

const NO_STYLE_ELEMENTS: esbuild.Plugin = {
  name: "no-style-elements",
  setup(build) {
    build.onResolve({ filter: /^react-remove-scroll$/ }, () => ({
      path: at("dist/src/lib/remove-scroll.js"),
    }));
  },
};

async function script(entry: string, format: "esm" | "iife"): Promise<esbuild.BuildResult> {
  return esbuild.build({
    entryPoints: [at(entry)],
    bundle: true,
    minify: true,
    write: false,
    metafile: true,
    format,
    target: TARGET,
    legalComments: "none",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [NO_STYLE_ELEMENTS],
  });
}

const textOf = (r: esbuild.BuildResult): string => r.outputFiles?.[0]?.text ?? "";

const LICENCE_NAMES = ["LICENSE", "LICENSE.md", "license", "license.md", "LICENCE", "LICENSE.txt"];

/** The licence texts of every package whose code is in the page. */
function notices(results: readonly esbuild.BuildResult[]): string {
  const dirs = new Set<string>();
  const add = (file: string): void => {
    const posix = path.resolve(file).replaceAll("\\", "/");
    const dir = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(posix)?.[1];
    if (dir !== undefined) dirs.add(dir);
  };
  for (const r of results) for (const file of Object.keys(r.metafile?.inputs ?? {})) add(file);
  add(fileURLToPath(import.meta.resolve("tailwindcss/package.json")));
  const parts = [...dirs].sort().map((dir) => {
    const pkg = JSON.parse(readFileSync(`${dir}/package.json`, "utf8")) as Record<string, string>;
    let text = "";
    for (const name of LICENCE_NAMES) {
      try {
        text = readFileSync(`${dir}/${name}`, "utf8").trim();
        break;
      } catch {
        // Not under this name.
      }
    }
    return `${pkg.name} ${pkg.version}\nLicence: ${pkg.license}\n\n${text}\n`;
  });
  const shadcn =
    "The components follow shadcn/ui (MIT, Copyright (c) 2023 shadcn), written again for this page.\n";
  return `${shadcn}\n${parts.join(`\n${"-".repeat(72)}\n\n`)}`;
}

const head = (title: string, policy: string, more: string): string => `<!doctype html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>${title}</title>
${more}</head>
<body>
<div id="root"></div>
<noscript><p>This page needs JavaScript. Without it, use the itsyncs command on the server.</p></noscript>
`;

const LINKS = `<script src="./theme.js"></script>
<link rel="stylesheet" href="./app.css">
<link rel="icon" href="./favicon.svg" type="image/svg+xml">
<link rel="icon" href="./favicon-32.png" sizes="32x32" type="image/png">
<link rel="apple-touch-icon" href="./apple-touch-icon-180.png">
<link rel="manifest" href="./app.webmanifest">
<script type="module" src="./app.js"></script>
`;

const icon = (name: string, sizes: string, purpose: string): Record<string, string> => ({
  src: `./${name}`,
  sizes,
  type: "image/png",
  purpose,
});

const MANIFEST = {
  name: "ItSyncs",
  short_name: "ItSyncs",
  start_url: "./",
  scope: "./",
  display: "standalone",
  icons: [
    icon("app-icon-192.png", "192x192", "any"),
    icon("app-icon-512.png", "512x512", "any"),
    icon("app-icon-maskable-512.png", "512x512", "maskable"),
  ],
};

export const pageHtml = (title: string): string => `${head(title, CSP, LINKS)}</body>\n</html>\n`;

const hash = (text: string): string =>
  `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

/** The demo as one file. It loads nothing, so its policy names only the hashes of its own parts. */
function oneFile(css: string, theme: string, app: string): string {
  const safe = (js: string): string => js.replaceAll("</script", "<\\/script");
  const [a, b] = [safe(theme), safe(app)];
  const policy = `default-src 'none'; script-src ${hash(a)} ${hash(b)}; style-src ${hash(css)}; img-src data:; base-uri 'none'; form-action 'none'`;
  const more = `<script>${a}</script>\n<style>${css}</style>\n`;
  return `${head("ItSyncs, demo", policy, more)}<script>${b}</script>\n</body>\n</html>\n`;
}

async function main(): Promise<void> {
  const [css, theme, app, demo, demoOne] = await Promise.all([
    smallCss(),
    script("dist/src/boot.js", "iife"),
    script("dist/src/main.js", "esm"),
    script("dist/demo-js/main.js", "esm"),
    script("dist/demo-js/main.js", "iife"),
  ]);
  for (const [folder, code] of [
    ["web", app],
    ["demo", demo],
  ] as const) {
    const out = at(`dist/${folder}`);
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    cpSync(at("assets"), out, { recursive: true });
    writeFileSync(`${out}/app.css`, css);
    writeFileSync(`${out}/theme.js`, textOf(theme));
    writeFileSync(`${out}/app.js`, textOf(code));
    writeFileSync(`${out}/index.html`, pageHtml("ItSyncs"));
    writeFileSync(`${out}/app.webmanifest`, JSON.stringify(MANIFEST));
    writeFileSync(`${out}/licences.txt`, notices([app, theme]));
    writeFileSync(`${out}/security-headers.json`, `${JSON.stringify(HEADERS, null, 2)}\n`);
  }
  writeFileSync(at("dist/demo/demo.html"), oneFile(css, textOf(theme), textOf(demoOne)));
  const kb = (n: number): string => `${(n / 1000).toFixed(1)} kB`;
  for (const name of ["index.html", "theme.js", "app.css", "app.js"]) {
    const bytes = readFileSync(at(`dist/web/${name}`));
    const line = `${name.padEnd(12)} ${kb(bytes.length)}, gzip ${kb(gzipSync(bytes).length)}\n`;
    process.stdout.write(line);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
