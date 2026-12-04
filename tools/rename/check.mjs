#!/usr/bin/env node
/**
 * Fails when a place a user sees still holds the product's old name, after the rename to ItSyncs
 * (tools/rename/itsyncs.mjs, docs/RENAME.md). For local checks; there is no CI.
 *
 *   npm run build && npm run plugin:build && npm run admin:build
 *   node tools/rename/check.mjs [--root <folder>]
 *
 * It looks at what ships and what a user reads: the compiled server and plugin code, the plugin's
 * bundle and manifest, the admin page's bundle, the Docker files, the try tooling and the docs. It
 * allows the places the rename keeps on purpose (KEEP in itsyncs.mjs) and, in built code, the old
 * names that the old-names files define so that they still work. Exit code 0: clean. 1: old names
 * found. 2: a build is missing.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { KEEP } from "./itsyncs.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({
  options: { root: { type: "string", default: path.resolve(HERE, "..", "..") } },
});
const ROOT = path.resolve(values.root);
const rel = (file) => path.relative(ROOT, file).replaceAll("\\", "/");

/** The old product name, and the plugin's old working name. */
const OLD = /obsidockd|sync prototype/i;

/** Where the old names still work on purpose. Their string literals are allowed in built code. */
const OLD_NAME_FILES = ["packages/server-app/src/old-names.ts", "packages/plugin/src/old-names.ts"];

/** Built places that must exist. Run the builds first. */
const BUILT = [
  ["dist/plugin/main.js", "npm run plugin:build"],
  ["dist/plugin/manifest.json", "npm run plugin:build"],
  ["dist/plugin/styles.css", "npm run plugin:build"],
  ["packages/admin-web/dist/web", "npm run admin:build"],
  ["packages/server-app/dist/src", "npm run build"],
];

/** The packages whose compiled code ships in the server, the image or the plugin. */
const SHIPPED = [
  "server-app",
  "server-core",
  "server-store",
  "protocol",
  "sync-rules",
  "plugin",
  "plugin-host",
  "plugin-store",
  "device-core",
  "obsidian-host",
  "ui",
  "ui-admin",
];

/** Everything shipped or read by a user, as folders or files below the root. */
const PLACES = [
  "dist/plugin",
  "packages/admin-web/dist/web",
  ...SHIPPED.map((name) => `packages/${name}/dist/src`),
  "packages/plugin/manifest.json",
  "packages/server-app/docker",
  "compose.yaml",
  "tools/docker",
  "tools/try",
  "docs",
  "specs",
  "README.md",
  "TRY-IT.md",
  "LICENSE",
  ...readdirSync(path.join(ROOT, "packages")).flatMap((name) =>
    ["README.md", "LICENSE"].map((file) => `packages/${name}/${file}`),
  ),
];

/** Files a user reads that name the old names on purpose. */
const SKIP = new Set([
  "docs/ORCHESTRATION-LOG.md",
  "docs/RENAME.md",
  "packages/server-app/dist/src/old-names.js",
  "packages/server-app/dist/src/old-names.d.ts",
  "packages/plugin/dist/src/old-names.js",
  "packages/plugin/dist/src/old-names.d.ts",
]);

const TEXT =
  /\.(?:[cm]?js|ts|json|css|html|md|txt|ya?ml|sh|cmd|svg|webmanifest)$|(?:^|\/)(?:Dockerfile|Caddyfile|LICENSE)$/;

/** The string literals of the old-names files that hold an old name, longest first. */
function allowedLiterals() {
  const out = [];
  for (const file of OLD_NAME_FILES) {
    const full = path.join(ROOT, file);
    if (!existsSync(full)) continue;
    for (const match of readFileSync(full, "utf8").matchAll(/"([^"\n]*)"|`([^`\n]*)`/g)) {
      const text = (match[1] ?? match[2] ?? "").replace(/\$\{[^}]*\}/g, "");
      for (const part of text.split(/\s*(?:\(|\)|")\s*/)) if (OLD.test(part)) out.push(part);
    }
  }
  return [...new Set(out)].sort((a, b) => b.length - a.length);
}

function files(place) {
  const full = path.join(ROOT, place);
  if (!existsSync(full)) return [];
  if (!statSync(full).isDirectory()) return [full];
  const out = [];
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const child = path.join(full, entry.name);
    if (entry.isDirectory()) out.push(...files(rel(child)));
    else out.push(child);
  }
  return out;
}

const missing = BUILT.filter(([place]) => !existsSync(path.join(ROOT, place)));
if (missing.length > 0) {
  for (const [place, command] of missing) console.error(`${place} is not built. Run: ${command}`);
  process.exit(2);
}

const allowed = allowedLiterals();
const found = [];
let looked = 0;
for (const file of new Set(PLACES.flatMap(files))) {
  const name = rel(file);
  if (SKIP.has(name) || !TEXT.test(name) || name.endsWith(".map")) continue;
  looked++;
  if (OLD.test(name)) found.push(`${name}: the name of the file`);
  const lines = readFileSync(file, "utf8").split("\n");
  for (const [index, line] of lines.entries()) {
    let rest = line;
    for (const [pattern] of KEEP) rest = rest.replace(pattern, "");
    // Built code carries the old names that still work; text a user reads does not.
    if (name.includes("dist/")) {
      for (const literal of allowed) rest = rest.replaceAll(literal, "");
      // The device's database names (KEEP) after a minifier renamed `vaultId`.
      rest = rest.replace(/`obsidockd-\$\{[A-Za-z_$][\w$]*\}\.?`/g, "");
    }
    const hit = OLD.exec(rest);
    if (hit === null) continue;
    const from = Math.max(0, hit.index - 50);
    found.push(`${name}:${index + 1}: ${rest.slice(from, hit.index + 60).trim()}`);
  }
}

if (found.length === 0) {
  console.log(`rename check: ${looked} files, no old name where a user looks.`);
} else {
  console.log(`rename check: ${found.length} places still hold an old name:`);
  for (const line of found) console.log(`  ${line}`);
  process.exitCode = 1;
}
