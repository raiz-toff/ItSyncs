/**
 * The server for a try on one computer.
 *
 *   node dist/try/server.mjs start                          start it. Ctrl+C stops it
 *   node dist/try/server.mjs start --phone <https address>  for a phone too, behind Tailscale Serve
 *   node dist/try/server.mjs start --phone no               for this computer alone again
 *   node dist/try/server.mjs pair [--device <name>]         a code, as the page makes it
 *   node dist/try/server.mjs status | attention | devices | setup-code
 *   node dist/try/server.mjs reset-code                     a one-time code for a new admin password
 *   node dist/try/server.mjs where                          where the data and the log are
 *   node dist/try/server.mjs backup [--to <folder or file.tar>]   back up everything, while it runs
 *   node dist/try/server.mjs verify --from <backup>         check that a backup is whole
 *   node dist/try/server.mjs restore --from <backup> [--replace]  bring a backup back. Stop the server first
 *   node dist/try/server.mjs export --to <folder> [--history]     the notes as plain files
 *   node dist/try/server.mjs data-version                   the version of the data
 *   node dist/try/server.mjs clean                          delete the data of the try
 *
 * `--data <folder>` and `--port <number>` may be added to each of them.
 * The server is started as a test server: it says to each device that its vault is for tests.
 */
import { spawn } from "node:child_process";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(ROOT, "packages", "server-app", "dist", "src", "cli.js");
/** Backup, restore and export: passed on to the server's own command, with the try's settings. */
const DATA_COMMANDS = ["backup", "verify", "restore", "export", "data-version"];
const COMMANDS = [
  "start",
  "pair",
  "status",
  "attention",
  "devices",
  "setup-code",
  "reset-code",
  "where",
  "clean",
  ...DATA_COMMANDS,
];
const MARK = "this-is-an-itsyncs-try.txt";
const VAULT = "notes";

function stop(words) {
  console.error(words);
  process.exit(1);
}

function wordsGiven() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        phone: { type: "string" },
        data: { type: "string" },
        port: { type: "string" },
        device: { type: "string" },
        to: { type: "string" },
        from: { type: "string" },
        replace: { type: "boolean" },
        history: { type: "boolean" },
      },
    });
  } catch (cause) {
    return stop(cause.message);
  }
}
const { values, positionals } = wordsGiven();
const [command = "start", ...more] = positionals;
if (more.length > 0 || !COMMANDS.includes(command)) stop(`Use one of: ${COMMANDS.join(", ")}`);
if (!existsSync(CLI)) stop("The server is not built yet. Run:  npm run try");

const home = path.resolve(values.data ?? path.join(homedir(), "itsyncs-try"));
const port = Number(values.port ?? 8080);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  stop("--port must be a number up to 65535");
}
const logFile = path.join(home, "server.log");
const phoneFile = path.join(home, "phone-address.txt");
const notes = path.join(home, "data", "vaults", VAULT);

if (command === "where") {
  console.log(`The data:  ${path.join(home, "data")}\nThe notes: ${notes}\nThe log:   ${logFile}`);
  process.exit(0);
}
if (command === "clean") await clean();

const phone = phoneAddress();
if (command === "start") {
  if (existsSync(home) && !existsSync(path.join(home, MARK))) {
    stop(`${home} is there already, and no try made it. Name another folder with --data.`);
  }
  mkdirSync(path.join(home, "run"), { recursive: true, mode: 0o700 });
  const words = "The data of a try of ItSyncs. No real notes belong here.\n";
  writeFileSync(path.join(home, MARK), words);
  if (values.phone !== undefined) writeFileSync(phoneFile, `${phone ?? "no"}\n`);
}

// Settings for another server must not reach this one.
const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("ITSYNCS_"));
const env = {
  ...Object.fromEntries(inherited),
  NODE_NO_WARNINGS: "1",
  ITSYNCS_DATA_DIR: path.join(home, "data"),
  ITSYNCS_CONTROL_SOCKET:
    process.platform === "win32"
      ? `\\\\.\\pipe\\itsyncs-try-${port}`
      : path.join(home, "run", "control.sock"),
  // This computer alone can reach it. A phone comes in through Tailscale Serve, which runs here too.
  ITSYNCS_LISTEN: `127.0.0.1:${port}`,
  ITSYNCS_VAULTS: VAULT,
  ITSYNCS_TEST_SERVER: "yes",
  // The page then shows the commands of the try, such as `node dist/try/server.mjs reset-code`.
  ITSYNCS_RUNS_IN: "try",
  ...(phone === null
    ? {}
    : { ITSYNCS_PUBLIC_URL: phone, ITSYNCS_TRUSTED_PROXIES: "127.0.0.1" }),
};

if (command === "start") start();
else {
  const args = [command];
  if (command === "pair") {
    args.push("--vault", VAULT, "--server", phone ?? `http://127.0.0.1:${port}`);
    if (values.device !== undefined) args.push("--device", values.device);
  }
  if (DATA_COMMANDS.includes(command)) {
    // A backup is brought back into the data of this try, unless another folder is named.
    const intoTry = command === "restore" && values.to === undefined;
    if (intoTry && existsSync(home) && !existsSync(path.join(home, MARK))) {
      stop(`${home} is there already, and no try made it. Name another folder with --data.`);
    }
    if (intoTry) {
      mkdirSync(path.join(home, "run"), { recursive: true, mode: 0o700 });
      writeFileSync(path.join(home, MARK), "The data of a try of ItSyncs. No real notes belong here.\n");
    }
    const to = values.to ?? (intoTry ? path.join(home, "data") : undefined);
    if (to !== undefined) args.push("--to", path.resolve(to));
    if (values.from !== undefined) args.push("--from", path.resolve(values.from));
    if (values.replace) args.push("--replace");
    if (values.history) args.push("--history");
  }
  const child = spawn(process.execPath, [CLI, ...args], { env, stdio: "inherit" });
  child.once("close", (code) => process.exit(code ?? 1));
}

/** The address given now or at an earlier start, or null. */
function phoneAddress() {
  const kept = existsSync(phoneFile) ? readFileSync(phoneFile, "utf8").trim() : "no";
  const given = values.phone ?? kept;
  if (given === "no") return null;
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?\/?$/i.test(given)) {
    stop("--phone needs an address such as https://my-computer.my-net.ts.net, or the word no");
  }
  return given.replace(/\/$/, "");
}

function start() {
  const log = createWriteStream(logFile, { flags: "a" });
  const child = spawn(process.execPath, [CLI, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  // Ctrl+C reaches the server too. It finishes what it is writing, and this window waits for it.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  child.stderr.on("data", (piece) => {
    process.stderr.write(piece);
    log.write(piece);
  });
  let code = null;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const said = logLine(line);
    // The code of the first start is for the screen, and for no file.
    if (said.code === "setup-code") code = said.setupCode;
    else {
      log.write(`${line}\n`);
      if (said.level === "error" || said.level === "warn") {
        console.log(`  ${said.level}: ${said.code}${said.result ? ` (${said.result})` : ""}`);
      }
    }
    if (said.code === "serving") tell(code);
  });
  child.once("close", (ended) => {
    log.end();
    if (ended === 0) console.log("\nThe server has stopped. Nothing is lost.");
    else console.log(`\nThe server ended (${ended}). The reason is above, or in ${logFile}`);
    process.exit(ended ?? 1);
  });
}

function tell(code) {
  console.log(`
The server runs. Leave this window open. Ctrl+C stops it.
`);
  console.log(`  Its page:    ${phone ?? `http://localhost:${port}`}`);
  if (code !== null) {
    console.log(`  Setup code:  ${code}   (type it into the page. It works for 30 minutes)`);
  }
  console.log(`  Vault:       ${VAULT}\n  Notes:       ${notes}\n  Log:         ${logFile}`);
  if (phone === null) return;
  console.log(`
  This start is for a phone too. Use ${phone} on every device, and on this computer.
  In another window, this must have run once:  tailscale serve --bg ${port}`);
}

function logLine(line) {
  try {
    return JSON.parse(line) ?? {};
  } catch {
    return {};
  }
}

async function clean() {
  if (!existsSync(home)) {
    console.log("There is nothing to delete.");
    process.exit(0);
  }
  if (!existsSync(path.join(home, MARK))) {
    stop(`No try made ${home}, so nothing is deleted.`);
  }
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const said = await new Promise((resolve) => {
    ask.question(`Delete ${home} with all its notes and history? Type yes: `, resolve);
  });
  ask.close();
  if (said.trim() === "yes") {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      stop("Not everything could be deleted. Stop the server first, and try again.");
    }
    console.log("Deleted. Your test vaults are still there: delete their folders yourself.");
  } else console.log("Nothing was deleted.");
  process.exit(0);
}
