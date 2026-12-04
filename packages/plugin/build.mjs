/**
 * Builds the plugin: `dist/plugin/main.js`, `manifest.json` and `styles.css` in the repository's root.
 *
 * Run `npm run plugin:build`, which compiles the packages and checks the types against the published
 * types of Obsidian first. The build fails when anything but plugin code would get into the bundle.
 *
 *   node packages/plugin/build.mjs                the release build: consent, no test-vault note
 *   node packages/plugin/build.mjs --test-build   the test build: test vaults only (`npm run try`)
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..", "..");
export const TARGET = path.join(ROOT, "dist", "plugin");

/** Every package whose code may be in the bundle. All of them are MIT. */
const ALLOWED = [
  "device-core",
  "obsidian-host",
  "plugin",
  "plugin-host",
  "plugin-store",
  "protocol",
  "sync-rules",
  "ui",
];

/**
 * The one build-time switch (specs/005-plugin-safety, S19). True, as a release is built: the plugin
 * needs no note of a test vault, and the person's consent is asked once in each vault. False: the
 * plugin works only in a vault that holds the note of a test vault.
 *
 * It is on since version 0.1.0. The test build is still made, with `--test-build` on the command
 * line or `bundlePlugin({ release: false })`: the try tooling (tools/try/build.mjs) uses it, and the
 * end-to-end tests build both.
 */
export const RELEASE_BEHAVIOUR = true;

/** The argument that makes the test build from the command line. */
export const TEST_BUILD_FLAG = "--test-build";

const BANNER = {
  release: "/* ItSyncs. MIT. Not affiliated with Obsidian. */",
  test: "/* ItSyncs, test build: for test vaults only. MIT. Not affiliated with Obsidian. */",
};

export async function bundlePlugin({ minify = true, release = RELEASE_BEHAVIOUR } = {}) {
  const result = await build({
    entryPoints: [path.join(HERE, "obsidian", "main.ts")],
    absWorkingDir: ROOT,
    bundle: true,
    external: ["obsidian"],
    format: "cjs",
    target: "es2022",
    platform: "browser",
    treeShaking: true,
    minify,
    sourcemap: false,
    write: false,
    metafile: true,
    legalComments: "none",
    logLevel: "warning",
    define: { ITSYNCS_RELEASE_BEHAVIOUR: release ? "true" : "false" },
    banner: { js: release ? BANNER.release : BANNER.test },
  });
  const inputs = Object.keys(result.metafile.inputs);
  for (const input of inputs) {
    const name = /^packages\/([^/]+)\//.exec(input)?.[1];
    const allowed = name !== undefined && ALLOWED.includes(name);
    if (!allowed || /\/(testing|test)\//.test(input)) {
      throw new Error(`${input} must not be in the plugin`);
    }
  }
  return { code: result.outputFiles[0].text, metafile: result.metafile };
}

/** Bytes of each package in the bundle. */
function sizes(metafile) {
  const out = {};
  for (const [input, { bytesInOutput }] of Object.entries(
    Object.values(metafile.outputs)[0].inputs,
  )) {
    const name = input.split("/")[1];
    out[name] = (out[name] ?? 0) + bytesInOutput;
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const release = !process.argv.includes(TEST_BUILD_FLAG);
  const { code, metafile } = await bundlePlugin({ release });
  rmSync(TARGET, { recursive: true, force: true });
  mkdirSync(TARGET, { recursive: true });
  writeFileSync(path.join(TARGET, "main.js"), code);
  const manifest = readFileSync(path.join(HERE, "manifest.json"), "utf8");
  writeFileSync(path.join(TARGET, "manifest.json"), manifest);
  const styles = readFileSync(path.join(ROOT, "packages", "ui", "styles", "device.css"), "utf8");
  writeFileSync(path.join(TARGET, "styles.css"), styles);
  const readme = readFileSync(path.join(HERE, "README.md"), "utf8");
  writeFileSync(path.join(TARGET, "README.md"), readme);
  console.log(`wrote ${TARGET}`);
  console.log(
    release ? "release build: consent, no test-vault note" : "test build: test vaults only",
  );
  console.log(`main.js ${code.length} bytes, ${gzipSync(code).length} compressed`);
  console.log(sizes(metafile));
}
