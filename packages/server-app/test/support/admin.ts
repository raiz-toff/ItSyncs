/** A browser's part of the admin API: the cookie, the token, and the headers a browser adds. */
import http from "node:http";
import type { TestContext } from "node:test";
import { cookieOf } from "#src/admin/sessions.js";
import { type RunningApp, type StartOptions, startApp } from "./app.js";
import { dataDirectory, openOn } from "./disk.js";

/** Cheap, so that a test of many sign-ins ends. */
export const CHEAP = { N: 2 ** 10, r: 8, p: 1 };
export const PASSWORD = "correct horse battery";

export interface RawAnswer {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly text: string;
  readonly body: Record<string, unknown>;
}

export interface RawRequest {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string | readonly string[]>>;
  readonly body?: string | Uint8Array;
  readonly agent?: http.Agent;
}

/** Sends exactly these headers and no others. */
export function raw(url: string, request: RawRequest = {}): Promise<RawAnswer> {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(url);
    const sent = http.request(
      {
        hostname,
        port,
        path: url.slice(new URL(url).origin.length),
        method: request.method ?? "GET",
        headers: { ...request.headers } as http.OutgoingHttpHeaders,
        agent: request.agent ?? false,
      },
      (response) => {
        const pieces: Buffer[] = [];
        response.on("data", (piece: Buffer) => pieces.push(piece));
        response.on("error", reject);
        response.on("end", () => {
          const text = Buffer.concat(pieces).toString("utf8");
          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // No JSON.
          }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, body });
        });
      },
    );
    sent.on("error", reject);
    sent.end(request.body);
  });
}

export class AdminBrowser {
  readonly url: string;
  readonly #through: Readonly<Record<string, string>>;
  cookie: string | null = null;
  csrf: string | null = null;

  /** `through` are headers a proxy adds. */
  constructor(url: string, through: Readonly<Record<string, string>> = {}) {
    this.url = url;
    this.#through = through;
  }

  get origin(): string {
    const proto = this.#through["x-forwarded-proto"];
    const host = this.#through.host ?? new URL(this.url).host;
    return `${proto ?? "http"}://${host}`;
  }

  headers(more: Readonly<Record<string, string>> = {}): Record<string, string> {
    return {
      ...this.#through,
      "sec-fetch-site": "same-origin",
      ...(this.cookie === null ? {} : { cookie: this.cookie }),
      ...more,
    };
  }

  #keep(answer: RawAnswer): RawAnswer {
    for (const line of answer.headers["set-cookie"] ?? []) {
      const pair = line.split(";")[0] ?? "";
      this.cookie = pair.endsWith("=") ? null : pair;
    }
    const csrf = answer.headers["x-csrf-token"];
    if (typeof csrf === "string") this.csrf = csrf;
    return answer;
  }

  async get(route: string): Promise<RawAnswer> {
    return this.#keep(await raw(`${this.url}/api/admin/${route}`, { headers: this.headers() }));
  }

  async post(
    route: string,
    body: unknown = {},
    more: Readonly<Record<string, string>> = {},
  ): Promise<RawAnswer> {
    return this.#keep(
      await raw(`${this.url}/api/admin/${route}`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: this.headers({
          "content-type": "application/json",
          "x-requested-with": "itsyncs-admin",
          origin: this.origin,
          ...(this.csrf === null ? {} : { "x-csrf-token": this.csrf }),
          ...more,
        }),
      }),
    );
  }

  signIn(password: string = PASSWORD): Promise<RawAnswer> {
    return this.post("sign-in", { password });
  }

  async mustSignIn(password: string = PASSWORD): Promise<this> {
    const answer = await this.signIn(password);
    if (answer.status !== 200) throw new Error(`signing in answered ${answer.status}`);
    return this;
  }
}

export const cookieHeader = (secret: string, https: boolean): string =>
  cookieOf(secret, https).split(";")[0] ?? "";

export interface AdminApp extends RunningApp {
  readonly directory: string;
  readonly browser: AdminBrowser;
}

/** A server on the real storage, with no admin yet. */
export async function startFresh(t: TestContext, options: StartOptions = {}): Promise<AdminApp> {
  const directory = dataDirectory();
  const app = await startApp(t, {
    scryptCost: CHEAP,
    storage: openOn(directory),
    ...options,
    env: { ITSYNCS_WITHOUT_ADMIN: "no", ...options.env },
  });
  return { ...app, directory, browser: new AdminBrowser(app.url) };
}

/** The same with an admin, signed in. */
export async function startAdmin(t: TestContext, options: StartOptions = {}): Promise<AdminApp> {
  const app = await startFresh(t, options);
  const code = app.app.admin?.setupCode();
  const made = await app.browser.post("setup", { code, password: PASSWORD });
  if (made.status !== 200) throw new Error(`the first start answered ${made.status}`);
  return app;
}
