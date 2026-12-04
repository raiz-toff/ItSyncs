/**
 * The real server for the benchmark: the same `cli.js serve` that `npm run try` starts, on a free port
 * of 127.0.0.1, with its data in a folder of the caller's, and the probe loaded beside it.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// BENCH_SERVER_ROOT names another checkout whose server is started, such as the one of an older
// release, to measure this checkout's devices against it.
const ROOT = process.env.BENCH_SERVER_ROOT ?? path.join(HERE, "..", "..");
const CLI = path.join(ROOT, "packages", "server-app", "dist", "src", "cli.js");
const PROBE = path.join(HERE, "probe.mjs");
const FORBIDDEN_PORTS = new Set([8080]);

export function portFree(port) {
  if (FORBIDDEN_PORTS.has(port)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

export async function freePort(from = 18_700) {
  for (let port = from; port < from + 200; port++) if (await portFree(port)) return port;
  throw new Error("no free port");
}

/** The bytes of every file below a folder. */
export function folderBytes(folder) {
  if (!existsSync(folder)) return 0;
  let total = 0;
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) total += folderBytes(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

export class BenchServer {
  url;
  port;
  home;
  probeFile;
  #child = null;
  #env;
  lines = [];

  constructor(home) {
    this.home = home;
    this.probeFile = path.join(home, "probe.jsonl");
  }

  get data() {
    return path.join(this.home, "data");
  }

  async start({ profileDir = null } = {}) {
    mkdirSync(this.data, { recursive: true });
    this.port ??= await freePort();
    this.url = `http://127.0.0.1:${this.port}`;
    const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("ITSYNCS_"));
    this.#env = {
      ...Object.fromEntries(inherited),
      NODE_NO_WARNINGS: "1",
      ITSYNCS_DATA_DIR: this.data,
      ITSYNCS_CONTROL_SOCKET: `\\\\.\\pipe\\itsyncs-bench-${this.port}`,
      ITSYNCS_LISTEN: `127.0.0.1:${this.port}`,
      ITSYNCS_VAULTS: "notes",
      ITSYNCS_TEST_SERVER: "yes",
      ITSYNCS_WITHOUT_ADMIN: "yes",
      BENCH_PROBE: this.probeFile,
    };
    const flags = ["--import", pathToFileURL(PROBE).href];
    if (profileDir !== null) flags.push("--cpu-prof", `--cpu-prof-dir=${profileDir}`);
    const child = spawn(process.execPath, [...flags, CLI, "serve"], {
      env: this.#env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    this.#child = child;
    child.stderr.on("data", (piece) => this.lines.push(String(piece)));
    await new Promise((resolve, reject) => {
      child.once("exit", (code) => reject(new Error(`the server ended (${code}): ${this.lines.join("")}`)));
      createInterface({ input: child.stdout }).on("line", (line) => {
        this.lines.push(line);
        if (this.lines.length > 2000) this.lines.splice(0, 1000);
        if (line.includes('"serving"')) resolve();
      });
    });
  }

  /** A one-time code from the server's own command, used up as the plugin uses it. */
  async pair(deviceName) {
    const said = await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [CLI, "pair", "--vault", "notes", "--server", this.url],
        { env: this.#env },
        (error, stdout, stderr) => (error ? reject(new Error(stderr || error.message)) : resolve(stdout)),
      );
    });
    const code = /^code:\s+(\S+)/m.exec(said)?.[1];
    if (code === undefined) throw new Error(`no code: ${said}`);
    const answer = await fetch(`${this.url}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, deviceName, platform: "windows", pluginVersion: "bench" }),
    });
    const body = await answer.json();
    if (!answer.ok) throw new Error(`pairing refused: ${JSON.stringify(body)}`);
    return { device: body.device, vault: body.vault, token: body.token };
  }

  /** The probe's lines between two moments (milliseconds since 1970). */
  probe(from = 0, to = Number.POSITIVE_INFINITY) {
    if (!existsSync(this.probeFile)) return [];
    return readFileSync(this.probeFile, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line))
      .filter((p) => p.t >= from && p.t <= to);
  }

  last() {
    const lines = this.probe();
    return lines.at(-1) ?? null;
  }

  async stop() {
    const child = this.#child;
    if (child === null || child.exitCode !== null) return;
    const ended = new Promise((resolve) => child.once("exit", resolve));
    child.send("stop");
    const late = setTimeout(() => child.kill(), 120_000);
    await ended;
    clearTimeout(late);
    this.#child = null;
  }
}
