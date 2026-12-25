#!/usr/bin/env node
/**
 * Checks or writes the single release version across every file that carries it:
 *
 *   packages/plugin/manifest.json          "version": what Obsidian and BRAT read
 *   packages/plugin/versions.json          "<version>": minimum Obsidian version
 *   packages/plugin/package.json           "version": the plugin package
 *   packages/server-app/package.json       "version": what the server says
 *   packages/server-app/docker/Dockerfile  org.opencontainers.image.version="<version>"
 *
 * Usage:
 *   node tools/release/version.mjs            check that every place names the same version
 *   node tools/release/version.mjs 0.2.1      write 0.2.1 into every place
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const jsonPath = (rel) => path.join(ROOT, rel);
const readJson = (rel) => JSON.parse(readFileSync(jsonPath(rel), "utf8"));
const writeJson = (rel, value) => writeFileSync(jsonPath(rel), `${JSON.stringify(value, null, 2)}\n`);

const next = process.argv[2] ?? null;
if (next !== null && !VERSION_PATTERN.test(next)) {
  process.stderr.write(`Not a version of the form x.y.z: ${next}\n`);
  process.exit(1);
}

const manifest = readJson("packages/plugin/manifest.json");
const pluginPkg = readJson("packages/plugin/package.json");
const serverPkg = readJson("packages/server-app/package.json");
const versions = readJson("packages/plugin/versions.json");
const dockerfilePath = jsonPath("packages/server-app/docker/Dockerfile");
const dockerfile = readFileSync(dockerfilePath, "utf8");
const labelMatch = /org\.opencontainers\.image\.version="([^"]*)"/.exec(dockerfile);

if (next === null) {
  const found = new Set([
    manifest.version,
    pluginPkg.version,
    serverPkg.version,
    labelMatch?.[1] ?? "",
  ]);
  if (found.size !== 1 || !VERSION_PATTERN.test(manifest.version) || versions[manifest.version] !== manifest.minAppVersion) {
    process.stderr.write(
      `Version mismatch: manifest=${manifest.version}, plugin=${pluginPkg.version}, server=${serverPkg.version}, dockerfile=${labelMatch?.[1] ?? "missing"}\n`,
    );
    process.exit(1);
  }
  process.stdout.write(`${manifest.version}\n`);
  process.exit(0);
}

manifest.version = next;
pluginPkg.version = next;
serverPkg.version = next;
versions[next] = manifest.minAppVersion;

writeJson("packages/plugin/manifest.json", manifest);
writeJson("packages/plugin/package.json", pluginPkg);
writeJson("packages/server-app/package.json", serverPkg);
writeJson("packages/plugin/versions.json", versions);
writeFileSync(
  dockerfilePath,
  dockerfile.replace(
    /org\.opencontainers\.image\.version="[^"]*"/,
    `org.opencontainers.image.version="${next}"`,
  ),
);
process.stdout.write(`Updated release version to ${next}\n`);
