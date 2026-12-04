/** The server in a process of its own, on a fixed port, so that it can be killed and started again. */
import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { askControl } from "#src/control.js";
import { controlPath, type Paired, post } from "./app.js";

const CLI = fileURLToPath(new URL("../../src/cli.js", import.meta.url));
const CHILD = fileURLToPath(new URL("./serve-child.js", import.meta.url));

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

export interface Ended {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export class ServerProcess {
  readonly url: string;
  readonly env: NodeJS.ProcessEnv;
  readonly socket = controlPath();
  #child: ChildProcess | null = null;
  #ended: Promise<Ended> = Promise.resolve({ code: 0, signal: null });
  alive = false;
  stdout = "";
  stderr = "";

  constructor(directory: string, port: number, env: NodeJS.ProcessEnv = {}) {
    this.url = `http://127.0.0.1:${port}`;
    const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("ITSYNCS_"));
    this.env = {
      ...Object.fromEntries(inherited),
      NODE_NO_WARNINGS: "1",
      ITSYNCS_DATA_DIR: directory,
      ITSYNCS_LISTEN: `127.0.0.1:${port}`,
      ITSYNCS_CONTROL_SOCKET: this.socket,
      ITSYNCS_WITHOUT_ADMIN: "yes",
      ITSYNCS_UPDATE_CHECK: "no",
      ...env,
    };
  }

  /** Starts the real command. */
  start(): void {
    this.#spawn([CLI, "serve"]);
  }

  /** Starts the server that kills itself after so many writes. Negative never does. */
  startDying(points: number, where = "any"): void {
    this.#spawn([CHILD, `${points}`, where]);
  }

  #spawn(args: readonly string[]): void {
    this.stdout = "";
    this.stderr = "";
    const child = spawn(process.execPath, args, {
      env: this.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.#child = child;
    this.alive = true;
    child.stdout?.on("data", (piece: Buffer) => {
      this.stdout += piece.toString();
    });
    child.stderr?.on("data", (piece: Buffer) => {
      this.stderr += piece.toString();
    });
    this.#ended = new Promise((resolve) => {
      child.once("close", (code, signal) => {
        this.alive = false;
        resolve({ code, signal });
      });
    });
  }

  /** True once the server serves, and false when it ended first. */
  async serving(limitMs = 60_000): Promise<boolean> {
    const end = Date.now() + limitMs;
    const ready = (): boolean =>
      this.stdout.includes('"code":"serving"') && this.stdout.includes('"code":"listening"');
    while (this.alive && !ready()) {
      if (Date.now() > end) throw new Error(`the server does not serve: ${this.stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return this.alive;
  }

  /** Ends it as a service manager would. Windows has no such signal, so there it is a kill. */
  async stop(): Promise<Ended> {
    this.#child?.kill("SIGTERM");
    return this.#ended;
  }

  async kill(): Promise<Ended> {
    this.#child?.kill("SIGKILL");
    return this.#ended;
  }

  ended(): Promise<Ended> {
    return this.#ended;
  }

  async ask(method: "GET" | "POST", route: string, body?: unknown) {
    return askControl(this.socket, method, route, body);
  }

  async pair(name: string): Promise<Paired> {
    const made = await this.ask("POST", "/pair", { vault: "notes", device: name });
    const answer = await post(`${this.url}/pair`, {
      code: (made.body as { code: string }).code,
      deviceName: name,
      platform: "test",
      pluginVersion: "0",
    });
    if (answer.status !== 200) throw new Error(`pairing answered ${answer.status}`);
    return answer.body as unknown as Paired;
  }
}
