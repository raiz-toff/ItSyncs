/** The real server in a process of its own, with its real storage, and what its folders hold. */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { hashOf, wait } from "./device.js";

const VAULT = "notes";
const CLI = path.join(
  path.dirname(createRequire(import.meta.url).resolve("@obsidockd/server-app/package.json")),
  "dist",
  "src",
  "cli.js",
);
const CHILD = fileURLToPath(new URL("./serve-child.js", import.meta.url));

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

export interface Revision {
  readonly file: string;
  readonly revision: string;
  readonly path: string;
  readonly hash: string;
  readonly state: string;
  readonly seq: number;
}

export class Server {
  readonly directory = mkdtempSync(path.join(tmpdir(), "itsyncs-plugin-e2e-"));
  readonly #socket: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly port: number;
  #child: ChildProcess | null = null;
  #ended: Promise<void> = Promise.resolve();
  alive = false;
  output = "";
  errors = "";
  /** Every line of every run, for a search for secrets. */
  everything = "";

  private constructor(port: number, env: NodeJS.ProcessEnv) {
    this.port = port;
    const name = `itsyncs-plugin-e2e-${randomBytes(6).toString("hex")}`;
    this.#socket =
      process.platform === "win32" ? `\\\\.\\pipe\\${name}` : path.join(tmpdir(), name, "sock");
    const inherited = Object.entries(process.env).filter(([key]) => !key.startsWith("ITSYNCS_"));
    this.#env = {
      ...Object.fromEntries(inherited),
      NODE_NO_WARNINGS: "1",
      ITSYNCS_DATA_DIR: path.join(this.directory, "data"),
      ITSYNCS_LISTEN: `127.0.0.1:${port}`,
      ITSYNCS_CONTROL_SOCKET: this.#socket,
      ITSYNCS_LOG_LEVEL: "debug",
      // No test asks GitHub anything.
      ITSYNCS_UPDATE_CHECK: "no",
      // A test that is not about the first start needs no admin.
      ITSYNCS_WITHOUT_ADMIN: "yes",
      ...env,
    };
  }

  static async make(env: NodeJS.ProcessEnv = {}): Promise<Server> {
    return new Server(await freePort(), env);
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** The real command. Settings given here stand until the next start. */
  async start(env: NodeJS.ProcessEnv = {}): Promise<void> {
    await this.#serve([CLI, "serve"], env);
  }

  /** The first start, as the admin page does it. */
  async makeAdmin(password = "correct horse battery"): Promise<void> {
    const { code } = await this.ask("GET", "/setup-code");
    const answer = await fetch(`${this.url}/api/admin/setup`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-requested-with": "itsyncs-admin",
        "sec-fetch-site": "same-origin",
        origin: this.url,
      },
      body: JSON.stringify({ code, password }),
    });
    if (answer.status !== 200) throw new Error(`the first start answered ${answer.status}`);
  }

  /** The same server with a guard that holds no delete, for a storm of them. */
  async startForStorm(): Promise<void> {
    await this.#serve([CHILD]);
  }

  async #serve(args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<void> {
    this.output = "";
    const child = spawn(process.execPath, args, {
      env: { ...this.#env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.#child = child;
    this.alive = true;
    child.stdout?.on("data", (piece: Buffer) => {
      this.output += piece.toString();
      this.everything += piece.toString();
    });
    child.stderr?.on("data", (piece: Buffer) => {
      this.errors += piece.toString();
    });
    this.#ended = new Promise((resolve) => {
      child.once("close", () => {
        this.alive = false;
        resolve();
      });
    });
    await wait(
      () =>
        !this.alive ||
        (this.output.includes('"code":"serving"') && this.output.includes('"code":"listening"')),
      "the server to serve",
    );
    if (!this.alive) throw new Error(`the server ended: ${this.errors}${this.output}`);
  }

  async kill(): Promise<void> {
    this.#child?.kill("SIGKILL");
    await this.#ended;
  }

  async end(): Promise<void> {
    await this.kill();
    rmSync(this.directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }

  /** Asks over the control socket, as the server's own command does. */
  ask(method: "GET" | "POST", route: string, body?: unknown): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const request = http.request(
        {
          socketPath: this.#socket,
          method,
          path: route,
          headers: body === undefined ? {} : { "content-type": "application/json" },
        },
        (response) => {
          let text = "";
          response.on("data", (piece: Buffer) => {
            text += piece.toString();
          });
          response.on("end", () => resolve(JSON.parse(text) as Record<string, unknown>));
        },
      );
      request.on("error", reject);
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  async code(): Promise<{ shortCode: string; code: string; link: string }> {
    const made = await this.ask("POST", "/pair", { vault: VAULT, server: this.url });
    return made as { shortCode: string; code: string; link: string };
  }

  /** The plain files, by path, as hashes. */
  files(): Map<string, string> {
    const root = path.join(this.directory, "data", "vaults", VAULT);
    const out = new Map<string, string>();
    const walk = (folder: string): void => {
      for (const entry of readdirSync(path.join(root, folder), { withFileTypes: true })) {
        const name = folder === "" ? entry.name : `${folder}/${entry.name}`;
        if (entry.isDirectory()) walk(name);
        else out.set(name, hashOf(readFileSync(path.join(root, name))));
      }
    };
    try {
      walk("");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
    return new Map([...out].sort(([a], [b]) => (a < b ? -1 : 1)));
  }

  /** The history as the server's database has it. */
  history(): { readonly revisions: readonly Revision[]; readonly live: Map<string, string> } {
    const file = readdirSync(path.join(this.directory, "data", "db")).find(
      (name) => /\.(db|sqlite3?)$/.test(name) && !name.startsWith("admin"),
    );
    if (file === undefined) throw new Error("the server has no database");
    const db = new DatabaseSync(path.join(this.directory, "data", "db", file), { readOnly: true });
    try {
      const revisions = db
        .prepare(
          "SELECT file, revision, path, hash, state, seq FROM revisions ORDER BY seq, ordinal",
        )
        .all() as unknown as Revision[];
      const bare = (hash: string): string => hash.replace("sha256:", "");
      const rows = db
        .prepare(
          `SELECT files.path AS path, r.hash AS hash FROM files
           JOIN revisions r ON r.revision = files.latest AND r.vault = files.vault
           WHERE files.state = 'live'`,
        )
        .all() as unknown as { path: string; hash: string }[];
      return {
        revisions: revisions.map((each) => ({ ...each, hash: bare(each.hash) })),
        live: new Map(
          rows
            .map((row): [string, string] => [row.path, bare(row.hash)])
            .sort(([a], [b]) => (a < b ? -1 : 1)),
        ),
      };
    } finally {
      db.close();
    }
  }

  /** The hashes of every content the server still has, checked against the bytes. */
  blobs(): Set<string> {
    const root = path.join(this.directory, "data", "blobs");
    const out = new Set<string>();
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
      const bytes = readFileSync(path.join(entry.parentPath, entry.name));
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (hash !== entry.name) throw new Error("a stored content is damaged");
      out.add(hash);
    }
    return out;
  }
}
