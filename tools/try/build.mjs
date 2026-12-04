/**
 * `npm run try`: builds the server, its page and the plugin, puts what a person needs into `dist/try`
 * and `dist/plugin`, and says what to do next. It downloads nothing.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..", "..");
const TARGET = path.join(ROOT, "dist", "try");
const FILES = [
  "server.mjs",
  "vault.mjs",
  "start-server.cmd",
  "start-server.sh",
  "docker-compose.yaml",
];

const compiler = path.join(ROOT, "node_modules", "typescript", "bin", "tsc");
if (!existsSync(compiler)) {
  console.error("Something is missing. Run this first, in the same folder:  npm ci");
  process.exit(1);
}
const run = (what, ...args) => {
  console.log(`${what} ...`);
  try {
    execFileSync(process.execPath, args, { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"] });
  } catch (cause) {
    console.error(`${what}: failed.\n${cause.stdout ?? ""}`);
    process.exit(1);
  }
};
run("Building the packages (one or two minutes the first time)", compiler, "-b");
run("Building the server's page", path.join(ROOT, "packages/admin-web/dist/build/build.js"));
// The test build: it works only in a vault that holds the note of a test vault.
run("Building the plugin (test build)", path.join(ROOT, "packages/plugin/build.mjs"), "--test-build");

rmSync(TARGET, { recursive: true, force: true });
mkdirSync(TARGET, { recursive: true });
for (const name of FILES) copyFileSync(path.join(HERE, name), path.join(TARGET, name));

const vault = (name) => (process.platform === "win32" ? `C:\\itsyncs-test\\${name}` : `$HOME/itsyncs-test/${name}`);
console.log(`
Ready.
  The plugin:  ${path.join(ROOT, "dist", "plugin")}
  The server:  ${TARGET}

What to do next. Everything is explained in TRY-IT.md.

  1. Start the server, and leave the window open:
       node dist/try/server.mjs start
     It shows a setup code and an address. Open the address in a browser.

  2. In a second window, make two test vaults:
       node dist/try/vault.mjs "${vault("Test one")}" --notes
       node dist/try/vault.mjs "${vault("Test two")}"

  3. Open both folders as vaults in Obsidian, and connect them with a code from the server's page.

Use test vaults only. Never use a vault with your real notes.`);
