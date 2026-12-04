/**
 * Makes the folder a release of the plugin is made of: `dist/release/<version>/` in the repository's
 * root, with `main.js`, `manifest.json`, `styles.css` and `versions.json`, and beside them the licence
 * and the README. These are the files a GitHub release needs for BRAT and for Obsidian's directory,
 * under a tag that equals the version. Nothing is published, tagged or pushed here.
 *
 * The version is written in one place, `manifest.json`. The script stops when `package.json` or
 * `versions.json` say another one, and when the manifest breaks a rule of Obsidian's directory that
 * a script can check (https://docs.obsidian.md/Reference/Manifest, read 2026-12-03).
 *
 * Run `npm run plugin:release`.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundlePlugin, RELEASE_BEHAVIOUR } from "./build.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..", "..");

/** What Obsidian's directory refuses in a manifest, each as one sentence. Empty: nothing found. */
export function manifestProblems(manifest) {
  const out = [];
  const text = (key) => (typeof manifest[key] === "string" ? manifest[key] : "");
  for (const key of ["id", "name", "version", "minAppVersion", "description", "author"]) {
    if (text(key) === "") out.push(`"${key}" is missing.`);
  }
  if (typeof manifest.isDesktopOnly !== "boolean")
    out.push('"isDesktopOnly" must be true or false.');
  const id = text("id");
  if (!/^[a-z-]+$/.test(id)) out.push("The id may hold only lowercase letters and hyphens.");
  if (id.includes("obsidian")) out.push('The id may not contain "obsidian".');
  if (id.endsWith("plugin")) out.push('The id may not end with "plugin".');
  const name = text("name");
  if (/obsidian/i.test(name) || /\bobsi/i.test(name) || /sidian\b/i.test(name)) {
    out.push('The name may not include "Obsidian" or a variation like "Obsi-" or "-sidian".');
  }
  if (/\bplugin\b/i.test(name)) out.push('The name may not contain the word "Plugin".');
  if (/[^A-Za-z0-9 +()-]/.test(name)) {
    out.push(
      "The name may hold only Basic Latin letters, digits, spaces, hyphens, plus and brackets.",
    );
  }
  if (!/^\d+\.\d+\.\d+$/.test(text("version"))) out.push("The version must have the form x.y.z.");
  if (!/^\d+\.\d+\.\d+$/.test(text("minAppVersion")))
    out.push("minAppVersion must have the form x.y.z.");
  const description = text("description");
  if (description.length > 250) out.push("The description may have 250 characters at most.");
  if (description !== "" && !description.endsWith("."))
    out.push("The description must end with a period.");
  if (/^this is a plugin/i.test(description))
    out.push('The description may not start with "This is a plugin".');
  if (/obsidian plugin|plugin for obsidian/i.test(description)) {
    out.push("The description should not say that this is an Obsidian plugin.");
  }
  return out;
}

/** The release folder's files, by name. Throws with every problem found, before anything is written. */
export async function releaseFiles({ release = RELEASE_BEHAVIOUR } = {}) {
  const read = (...parts) => readFileSync(path.join(...parts), "utf8");
  const manifestText = read(HERE, "manifest.json");
  const manifest = JSON.parse(manifestText);
  const versions = JSON.parse(read(HERE, "versions.json"));
  const pack = JSON.parse(read(HERE, "package.json"));
  const problems = manifestProblems(manifest);
  if (pack.version !== manifest.version) {
    problems.push(
      `package.json says version ${pack.version}, manifest.json says ${manifest.version}.`,
    );
  }
  if (versions[manifest.version] !== manifest.minAppVersion) {
    problems.push(
      `versions.json must map ${manifest.version} to ${manifest.minAppVersion}, the manifest's minAppVersion.`,
    );
  }
  if (problems.length > 0) throw new Error(`The release was not made:\n- ${problems.join("\n- ")}`);
  const { code } = await bundlePlugin({ release });
  return {
    version: manifest.version,
    files: {
      "main.js": code,
      "manifest.json": manifestText,
      "styles.css": read(ROOT, "packages", "ui", "styles", "device.css"),
      "versions.json": `${JSON.stringify(versions, null, 2)}\n`,
      LICENSE: read(HERE, "LICENSE"),
      "README.md": read(HERE, "README.md"),
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { version, files } = await releaseFiles();
  // The rename to ItSyncs leaves the author and its address for the owner to fill in.
  if (/"FILL IN/.test(files["manifest.json"])) {
    console.error(
      "The release was not made: manifest.json still says FILL IN. Write the author and authorUrl first.",
    );
    process.exit(1);
  }
  const target = path.join(ROOT, "dist", "release", version);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(path.join(target, name), text);
    const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
    console.log(
      `${name.padEnd(14)} ${String(Buffer.byteLength(text)).padStart(8)} bytes  sha256 ${digest}`,
    );
  }
  console.log(`wrote ${target}`);
  console.log(
    `release behaviour: ${RELEASE_BEHAVIOUR ? "consent, no test-vault note" : "test vaults only"}`,
  );
  console.log(`for a GitHub release: tag ${version}, assets main.js, manifest.json, styles.css`);
}
