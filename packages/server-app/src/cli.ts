#!/usr/bin/env node
/** The `itsyncs` command: the server itself, and the commands that talk to a running one. */
import { parseArgs } from "node:util";
import {
  JournalUnusableError,
  KeyConversionRefused,
  StoreIoError,
  StoreLockedError,
} from "@obsidockd/server-store";
import { NoteMerge } from "@obsidockd/sync-rules";
import { type AppConfig, ConfigError, isHttpUrl, loadConfig, settingWarnings } from "./config.js";
import { askControl } from "./control.js";
import { DATA_OPTIONS, DATA_USAGE, dataCommand } from "./data-commands.js";
import { errorFields, Logger } from "./log.js";
import { App } from "./server.js";
import { type AdminProblem, openDiskStorage, type Storage } from "./storage.js";

const USAGE = `itsyncs <command>

  serve                                   run the server (the default)
  health                                  ask the running server whether it is up
  status                                  show the phase and what each vault holds
  attention                               show held deletes, files to look at, and alerts
  pair --vault <name> [--device <name>] [--server <address>]
                                          create a one-time pairing code
  exchange --server <address> --code <code|-> --device <name>
                                          exchange a code for a token, as a device would
  setup-code                              show the code of the first start
  reset-code                              make a one-time code that lets the owner choose a new
                                          password in the page, when every other way in is lost
  devices                                 list paired devices
  remove-device --device <id>             end a device's token at once
  action <kind> [--vault <name>] [--target <id>] [--base <revision>] [--head <seq>]
                                          an owner action, through the write lane
${DATA_USAGE}`;

class UsageError extends Error {
  override readonly name = "UsageError";
}

const print = (text: string): void => void process.stdout.write(`${text}\n`);

const OPTIONS = {
  vault: { type: "string" },
  device: { type: "string" },
  server: { type: "string" },
  code: { type: "string" },
  target: { type: "string" },
  base: { type: "string" },
  head: { type: "string" },
} as const;

/** Why no reset code was made, in whole sentences. */
const NO_RESET_CODE: Readonly<Record<string, string>> = {
  "first-start": "There is no admin yet. Use the setup code: itsyncs setup-code",
  "no-admin-page": "This server runs without its admin page.",
  "admin-data-missing":
    "db/admin.sqlite is gone, so there is no admin to reset. Put the file back from a backup, or start once with ITSYNCS_RESET_ADMIN=yes.",
  "admin-data-unusable":
    "db/admin.sqlite is damaged or of a newer version. Put the file back from a backup, or delete it and start once with ITSYNCS_RESET_ADMIN=yes.",
};

const PROBLEM: Readonly<Record<AdminProblem, string>> = {
  "admin-data-missing":
    "db/admin.sqlite is gone while there are devices or files. Nothing was changed, and devices sync on. Put the file back from a backup. To choose a new password instead, start once with ITSYNCS_RESET_ADMIN=yes.",
  "admin-data-unusable":
    "db/admin.sqlite is damaged or of a newer version. Nothing was changed, and devices sync on. Put the file back from a backup. To choose a new password instead, delete it and start once with ITSYNCS_RESET_ADMIN=yes.",
};

/** Exit codes a service manager can tell apart. */
const EXIT = { crashed: 70, inUse: 75, dataUnusable: 78 } as const;

/** Opens the data directory, or says in plain words why the server will not start. */
function openOrSay(config: AppConfig, log: Logger): Storage | number {
  const say = (reason: string, words: string, code: number): number => {
    log.error("start-refused", { result: reason });
    process.stderr.write(`itsyncs will not start: ${words}\n`);
    return code;
  };
  try {
    return openDiskStorage({ directory: config.dataDir, log, resetAdmin: config.resetAdmin });
  } catch (cause) {
    if (cause instanceof StoreLockedError) {
      const words = `another itsyncs already uses ${config.dataDir}. Stop it first.`;
      return say("data-in-use", words, EXIT.inUse);
    }
    if (cause instanceof KeyConversionRefused) {
      // Its own words say what to do. The copy made before the try stays in `before-update`.
      const words = `${cause.message} Nothing was changed in ${config.dataDir}.`;
      return say("names-not-converted", words, EXIT.dataUnusable);
    }
    if (cause instanceof JournalUnusableError) {
      const words = `${cause.message}. Nothing was changed in ${config.dataDir}. Restore the whole data directory from a backup, or start the version of the server that wrote it.`;
      return say("data-unusable", words, EXIT.dataUnusable);
    }
    const code = cause instanceof StoreIoError ? cause.code : systemCode(cause);
    if (code !== null) {
      const words = `${config.dataDir} cannot be used (${code}). Check that it exists, is on a local disk with free space, and belongs to the user the server runs as.`;
      return say("data-not-accessible", words, EXIT.dataUnusable);
    }
    throw cause;
  }
}

function systemCode(cause: unknown): string | null {
  const code = (cause as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? code : null;
}

async function serve(config: AppConfig): Promise<number> {
  const log = new Logger(config.logLevel);
  // A setting under the product's old name works, and the log says once what its new name is.
  for (const line of settingWarnings(process.env)) process.stderr.write(`${line}\n`);
  const opened = openOrSay(config, log);
  if (typeof opened === "number") return opened;
  const storage = opened;
  if (storage.adminProblem !== null) {
    process.stderr.write(`itsyncs runs without its admin page: ${PROBLEM[storage.adminProblem]}\n`);
  }
  return new Promise((resolve) => {
    const app = new App({
      config,
      storage,
      log,
      onCrash: () => resolve(EXIT.crashed),
      merge: new NoteMerge(),
    });
    if (config.allowPlainHttp) log.warn("plain-http-allowed");
    const stop = (): void => {
      app.stop().then(
        () => resolve(0),
        (cause: unknown) => {
          log.error("stop-failed", errorFields(cause));
          resolve(EXIT.crashed);
        },
      );
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    for (const event of ["uncaughtException", "unhandledRejection"] as const) {
      process.on(event, (cause: unknown) => {
        log.error("crashed", errorFields(cause));
        resolve(EXIT.crashed);
      });
    }
    app.start().catch((cause: unknown) => {
      log.error("start-failed", errorFields(cause));
      resolve(EXIT.crashed);
    });
  });
}

async function health(config: AppConfig): Promise<number> {
  const anyAddress = config.host === "0.0.0.0" || config.host === "::";
  const host = anyAddress ? "127.0.0.1" : config.host;
  const name = host.includes(":") ? `[${host}]` : host;
  try {
    const answer = await fetch(`http://${name}:${config.port}/healthz`, {
      signal: AbortSignal.timeout(4_000),
    });
    return answer.ok ? 0 : 1;
  } catch {
    return 1;
  }
}

async function control(
  config: AppConfig,
  method: "GET" | "POST",
  route: string,
  body?: unknown,
): Promise<Record<string, unknown> | null> {
  const answer = await askControl(config.controlSocket, method, route, body);
  const value = answer.body as Record<string, unknown>;
  if (answer.status === 200) return value;
  process.stderr.write(`refused: ${String(value.error)}\n`);
  return null;
}

async function pair(config: AppConfig, body: Record<string, unknown>): Promise<number> {
  const made = await control(config, "POST", "/pair", body);
  if (made === null) return 1;
  print(`code:       ${made.code}`);
  print(`short code: ${made.shortCode}`);
  if (typeof made.link === "string") print(`link:       ${made.link}`);
  else print("link:       none. Name the server's address with --server or ITSYNCS_PUBLIC_URL");
  print(`expires:    ${made.expiresAt}`);
  return 0;
}

async function resetCode(config: AppConfig): Promise<number> {
  const answer = await askControl(config.controlSocket, "POST", "/reset-code");
  const made = answer.body as Record<string, unknown>;
  if (answer.status !== 200) {
    const reason = String(made.error);
    process.stderr.write(`no code was made: ${NO_RESET_CODE[reason] ?? reason}\n`);
    return 1;
  }
  print(`code:    ${made.code}`);
  print(`expires: ${made.expiresAt}`);
  print("");
  print("Open the admin page, choose Forgot password?, then I have a code from the server.");
  print("The code works once, for 15 minutes. Devices keep syncing, and no note is touched.");
  print("Every browser is signed out, and the page shows new recovery codes.");
  return 0;
}

async function readLine(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
  return text.trim();
}

async function exchange(server: string, code: string, device: string): Promise<number> {
  if (!isHttpUrl(server)) throw new UsageError("--server must be an http or https address");
  const answer = await fetch(new URL("/pair", server), {
    method: "POST",
    headers: { "content-type": "application/json" },
    redirect: "error",
    body: JSON.stringify({
      code: code === "-" ? await readLine() : code,
      deviceName: device,
      platform: process.platform,
      pluginVersion: "cli",
    }),
  });
  const body = (await answer.json()) as Record<string, unknown>;
  if (!answer.ok) {
    process.stderr.write(`refused: ${String(body.error)}\n`);
    return 1;
  }
  print(`device: ${body.device}`);
  print(`vault:  ${body.vault}`);
  print(`token:  ${body.token}`);
  return 0;
}

async function main(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    // With the words of backup, restore and export (spec 003).
    options: { ...OPTIONS, ...DATA_OPTIONS },
    allowPositionals: true,
    strict: true,
  });
  const [command = "serve", kind, ...extra] = positionals;
  if (extra.length > 0 || (kind !== undefined && command !== "action")) {
    throw new UsageError("too many words");
  }
  const need = (name: keyof typeof OPTIONS): string => {
    const value = values[name];
    if (value === undefined) throw new UsageError(`--${name} is missing`);
    return value;
  };
  const config = loadConfig(process.env);
  // Backup, restore and export (spec 003).
  const done = kind === undefined ? await dataCommand(command, values, config) : null;
  if (done !== null) return done;
  switch (command) {
    case "serve":
      return serve(config);
    case "health":
      return health(config);
    case "pair":
      return pair(config, {
        vault: need("vault"),
        device: values.device,
        server: values.server,
      });
    case "exchange":
      return exchange(need("server"), need("code"), need("device"));
    case "status":
    case "attention":
    case "devices": {
      const answer = await control(config, "GET", `/${command}`);
      if (answer !== null) print(JSON.stringify(answer, null, 2));
      return answer === null ? 1 : 0;
    }
    case "setup-code": {
      const answer = await control(config, "GET", "/setup-code");
      if (answer !== null) print(String(answer.code));
      return answer === null ? 1 : 0;
    }
    case "reset-code":
      return resetCode(config);
    case "remove-device":
    case "action": {
      const body = command === "action" ? { ...values, action: kind } : { device: need("device") };
      const route = command === "action" ? "/owner-action" : "/remove-device";
      const answer = await control(config, "POST", route, body);
      if (answer !== null) print(JSON.stringify(answer, null, 2));
      return answer === null || answer.kind === "refused" ? 1 : 0;
    }
    default:
      throw new UsageError(`unknown command ${command}`);
  }
}

main(process.argv.slice(2))
  .catch((cause: unknown) => {
    const message = cause instanceof Error ? cause.message : "failed";
    process.stderr.write(`${message}\n`);
    const badArgs = (cause as NodeJS.ErrnoException | null)?.code?.startsWith("ERR_PARSE_ARGS");
    if (cause instanceof UsageError || badArgs) process.stderr.write(USAGE);
    return cause instanceof UsageError || cause instanceof ConfigError || badArgs ? 64 : 1;
  })
  .then((code) => {
    // Ends at once even when a crash left work behind that would keep the process alive.
    process.exit(code);
  });
