/** A real server on 127.0.0.1, and plain HTTP calls to it. */
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { type AppConfig, loadConfig } from "#src/config.js";
import { Logger } from "#src/log.js";
import { newDeviceId } from "#src/pairing.js";
import { App, type AppOptions } from "#src/server.js";
import type { Storage } from "#src/storage.js";
import { openMemoryStorage } from "./memory-storage.js";

export function controlPath(): string {
  const name = `itsyncs-test-${randomBytes(6).toString("hex")}`;
  return process.platform === "win32" ? `\\\\.\\pipe\\${name}` : path.join(tmpdir(), name, "sock");
}

export function testConfig(env: Record<string, string> = {}): AppConfig {
  return loadConfig({
    ITSYNCS_LISTEN: "127.0.0.1:0",
    ITSYNCS_CONTROL_SOCKET: controlPath(),
    ITSYNCS_VAULTS: "notes,other",
    ITSYNCS_LOG_LEVEL: "debug",
    // These tests are about devices. Those about the first start say "no".
    ITSYNCS_WITHOUT_ADMIN: "yes",
    // No test asks GitHub anything. Those about the update check name a stand-in on this machine.
    ITSYNCS_UPDATE_CHECK: "no",
    ...env,
  });
}

export interface RunningApp {
  readonly app: App;
  readonly config: AppConfig;
  readonly storage: Storage;
  readonly url: string;
  readonly lines: string[];
  readonly crashes: { count: number };
  /** Pairs a device over HTTP and returns what the server answered. */
  pair(vault?: string): Promise<Paired>;
  /** A token issued without HTTP, for a test that needs many devices. */
  issue(vault?: string): Paired;
  stop(): Promise<void>;
}

export interface Paired {
  readonly device: string;
  readonly vault: string;
  readonly token: string;
}

export interface StartOptions extends Partial<Omit<AppOptions, "config" | "log" | "onCrash">> {
  readonly env?: Record<string, string>;
}

export async function startApp(t: TestContext, options: StartOptions = {}): Promise<RunningApp> {
  const { env, ...rest } = options;
  const config = testConfig(env);
  const storage = options.storage ?? openMemoryStorage();
  const lines: string[] = [];
  const crashes = { count: 0 };
  const app = new App({
    stopGraceMs: 2_000,
    ...rest,
    config,
    storage,
    log: new Logger(config.logLevel, (line) => lines.push(line)),
    onCrash: () => {
      crashes.count++;
    },
  });
  const port = await app.start();
  t.after(() => app.stop());
  await until(() => app.driver.phase().kind === "serving", "the server serves");
  const url = `http://127.0.0.1:${port}`;
  return {
    app,
    config,
    storage,
    url,
    lines,
    crashes,
    stop: () => app.stop(),
    issue: (vault = "notes") => {
      const device = newDeviceId();
      const epoch = app.driver.epoch();
      if (epoch === null) throw new Error("the server does not serve");
      const facts = { device, vault, name: "", platform: "", pluginVersion: "", pairedAtMs: 0 };
      return { device, vault, token: storage.tokens.issue(facts, epoch) };
    },
    pair: async (vault = "notes") => {
      const code = app.codes.create(vault, null);
      if (code === null) throw new Error("no code");
      const answer = await post(`${url}/pair`, {
        code: code.longCode,
        deviceName: "test device",
        platform: "test",
        pluginVersion: "0",
      });
      if (answer.status !== 200) throw new Error(`pairing answered ${answer.status}`);
      return answer.body as unknown as Paired;
    },
  };
}

export interface HttpAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
}

export interface PostOptions {
  readonly token?: string | null;
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
}

export async function postRaw(
  url: string,
  body: string | Uint8Array,
  options: PostOptions = {},
): Promise<HttpAnswer> {
  const token = options.token ?? null;
  const answer = await fetch(url, {
    method: "POST",
    body: body as string,
    headers: {
      "content-type": "application/json",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...options.headers,
    },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const text = await answer.text();
  return {
    status: answer.status,
    body: JSON.parse(text) as Record<string, unknown>,
    headers: answer.headers,
  };
}

export function post(url: string, body: unknown, options: PostOptions = {}): Promise<HttpAnswer> {
  return postRaw(url, JSON.stringify(body), options);
}

/** Waits until `check` holds. */
export async function until(check: () => boolean, what: string, limitMs = 10_000): Promise<void> {
  const end = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
