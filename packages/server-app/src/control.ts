/** The local socket the command line talks to. Only the server's own user can open it. */
import { chmod, mkdir, unlink } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import path from "node:path";
import type { AppConfig } from "./config.js";
import { type DataSafety, dataRoutes } from "./data-safety.js";
import type { ServerDriver } from "./driver.js";
import { BodyLease, REFUSAL_STATUS, readBody } from "./http/body.js";
import { Budget, SMALL_BODY_BYTES } from "./http/limits.js";
import { refuse, reply } from "./http/reply.js";
import { errorFields, type Logger } from "./log.js";
import { type Outcome, type OwnerCalls, plain } from "./owner-calls.js";
import type { Overview } from "./storage.js";
import type { DeviceTokens } from "./tokens.js";

const ALERTS_SHOWN = 100;

export interface ControlOptions {
  readonly config: AppConfig;
  readonly driver: () => ServerDriver;
  readonly tokens: DeviceTokens;
  readonly calls: OwnerCalls;
  readonly overview: Overview | null;
  /** Whether there is an admin, and whether sync waits for one. */
  readonly adminState: () => Readonly<Record<string, unknown>>;
  /** The code of the first start, or null once there is an admin. */
  readonly setupCode: () => string | null;
  /**
   * A code that lets the owner choose a new password in the page, or why there is none: no admin yet,
   * or no admin page at all.
   */
  readonly resetCode: () => { readonly code: string; readonly untilMs: number } | string;
  readonly log: Logger;
  /** Backup and export (spec 003). Absent where nothing is on a disk. */
  readonly data?: DataSafety | null;
}

export class ControlServer {
  readonly #options: ControlOptions;
  readonly #server: http.Server;
  readonly #budget = new Budget(1024 * 1024);

  constructor(options: ControlOptions) {
    this.#options = options;
    this.#server = http.createServer((request, response) => {
      this.#handle(request, response).catch((cause: unknown) => {
        options.log.error("control-failed", errorFields(cause));
        void refuse(request, response, 500, "internal");
      });
    });
  }

  async listen(): Promise<void> {
    const socket = this.#options.config.controlSocket;
    const isPipe = process.platform === "win32";
    if (!isPipe) {
      await mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
      await removeStale(socket);
    }
    // The socket is created with no access for anyone else, so there is no moment it is open.
    const before = isPipe ? null : process.umask(0o177);
    try {
      await new Promise<void>((resolve, reject) => {
        this.#server.once("error", reject);
        this.#server.listen(socket, resolve);
      });
    } finally {
      if (before !== null) process.umask(before);
    }
    if (!isPipe) await chmod(socket, 0o600);
  }

  async close(): Promise<void> {
    if (!this.#server.listening) return;
    const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    this.#server.closeAllConnections();
    await closed;
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const route = `${request.method} ${request.url}`;
    if (route === "GET /status") return reply(request, response, 200, plain(this.#status()));
    if (route === "GET /devices") {
      return reply(request, response, 200, { devices: this.#options.tokens.list() });
    }
    if (route === "GET /attention") {
      return reply(request, response, 200, plain(this.#attention()));
    }
    if (route === "GET /setup-code") {
      const code = this.#options.setupCode();
      if (code === null) return refuse(request, response, 404, "no-setup-code");
      return reply(request, response, 200, { code });
    }
    if (route === "POST /reset-code") {
      const made = this.#options.resetCode();
      if (typeof made === "string") return refuse(request, response, 409, made);
      const expiresAt = new Date(made.untilMs).toISOString();
      return reply(request, response, 200, { code: made.code, expiresAt });
    }
    const handlers: Record<string, (body: Record<string, unknown>) => Outcome | Promise<Outcome>> =
      {
        "POST /pair": (body) => this.#options.calls.pair(body),
        "POST /remove-device": (body) => this.#options.calls.removeDevice(body),
        "POST /owner-action": (body) => this.#options.calls.ownerAction(body),
        // Backup and export (spec 003).
        ...dataRoutes(this.#options.data ?? null),
      };
    const handler = Object.hasOwn(handlers, route) ? handlers[route] : undefined;
    if (handler === undefined) return refuse(request, response, 404, "no-such-route");
    const lease = new BodyLease([this.#budget]);
    try {
      const body = await readBody(request, SMALL_BODY_BYTES, lease);
      if (!body.ok) {
        return await refuse(request, response, REFUSAL_STATUS[body.refusal], body.refusal);
      }
      const outcome = await handler(body.value);
      await reply(request, response, outcome.status, outcome.body);
    } finally {
      lease.release();
    }
  }

  #status(): unknown {
    const { overview } = this.#options;
    const { vaults } = this.#options.config;
    const driver = this.#options.driver();
    const phase = driver.phase();
    return {
      phase: phase.kind,
      ...(phase.kind === "held" ? { hold: phase.reason } : {}),
      waiting: driver.waiting(),
      ...this.#options.adminState(),
      vaults,
      ...(overview === null
        ? {}
        : {
            devicesSuspended: overview.devicesSuspended(),
            contents: vaults.map((vault) => overview.summary(vault)),
          }),
    };
  }

  /** What waits for the owner, and what the owner was told. */
  #attention(): unknown {
    const { overview, config } = this.#options;
    if (overview === null) return { holds: [], findings: [], alerts: [] };
    return {
      holds: config.vaults.flatMap((vault) => overview.holds(vault)),
      findings: config.vaults.flatMap((vault) => overview.findings(vault)),
      alerts: overview.alerts(ALERTS_SHOWN).map(({ id, atMs, alert }) => ({
        id,
        at: new Date(atMs).toISOString(),
        ...alert,
      })),
    };
  }
}

/** Removes a socket file that nothing listens on. One that answers is another server's. */
async function removeStale(socket: string): Promise<void> {
  const answered = await new Promise<boolean>((resolve) => {
    const probe = connect(socket);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
  if (answered) throw new Error("another server already uses the control socket");
  await unlink(socket).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== "ENOENT") throw cause;
  });
}

/** Asks the running server. Used by the command line. */
export function askControl(
  socketPath: string,
  method: "GET" | "POST",
  route: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        method,
        path: route,
        headers: body === undefined ? {} : { "content-type": "application/json" },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          try {
            const text = Buffer.concat(chunks).toString("utf8");
            resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) as unknown });
          } catch {
            reject(new Error("the server's answer could not be read"));
          }
        });
      },
    );
    request.on("error", reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
