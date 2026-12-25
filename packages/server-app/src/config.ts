/**
 * Configuration from the environment. Only facts the process needs before it can open its storage
 * belong here. No secret is read from the environment.
 */
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { VaultId } from "@obsidockd/protocol";
import { isRunsIn, RUNS_IN, type RunsIn } from "./how-it-runs.js";
import { LOG_LEVELS, type LogLevel } from "./log.js";
import { oldSettingWarnings, settingSuffix, settingsUnderOneName } from "./old-names.js";

export interface AppConfig {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly logLevel: LogLevel;
  /** The Unix socket, or on Windows the named pipe, the command line talks to. */
  readonly controlSocket: string;
  /** The vaults this server serves. */
  readonly vaults: readonly VaultId[];
  /** True when `ITSYNCS_VAULTS` was explicitly set in the environment rather than defaulted. */
  readonly vaultsExplicit?: boolean;
  /** Proxies whose forwarded headers are believed. */
  readonly trustedProxies: BlockList;
  /** Host names answered. Empty answers every name. */
  readonly allowedHosts: readonly string[];
  /** True allows plain HTTP from anywhere, for a trial on a private network only. */
  readonly allowPlainHttp: boolean;
  /** True says to a device that pairs that this server is for tests, with no real notes in it. */
  readonly testServer: boolean;
  /** The address devices use, for the deep link a pairing command prints. */
  readonly publicUrl: string | null;
  /** The path of that address, such as `/notes/`, under which requests may arrive. */
  readonly basePath: string;
  /** The folder with the admin page's files. */
  readonly webDir: string;
  /** Devices may sync while there is no admin, for a server used from the command line alone. */
  readonly withoutAdmin: boolean;
  /** Allows a new first start where the admin's data is gone. */
  readonly resetAdmin: boolean;
  /** Lines about the admin's account name the address that asked. */
  readonly logAddresses: boolean;
  /** False: this server asks nobody whether a newer version exists, whatever the page says. */
  readonly updateCheck: boolean;
  /** For tests alone: a stand-in for GitHub on this machine itself. Null: GitHub is asked. */
  readonly updateCheckTestUrl: string | null;
  /** How this server was started, which decides the commands the page shows. */
  readonly runsIn: RunsIn;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

/** A vault's name is a folder name for a later store, so it is kept to a safe alphabet. */
const VAULT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isVaultName(value: unknown): value is VaultId {
  return typeof value === "string" && VAULT_NAME.test(value);
}

/** Where the page's build puts it, beside this package. */
const DEFAULT_WEB_DIR = fileURLToPath(new URL("../../../admin-web/dist/web", import.meta.url));

const DEFAULT_SOCKET =
  process.platform === "win32" ? "\\\\.\\pipe\\itsyncs" : "/run/itsyncs/control.sock";

function listOf(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/** A whole number written in digits alone, within the range. */
function wholeNumber(text: string, min: number, max: number): number | null {
  if (!/^\d{1,9}$/.test(text)) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
}

function parseListen(value: string): { host: string; port: number } {
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(value);
  const host = match?.[1] ?? match?.[2];
  const port = wholeNumber(match?.[3] ?? "", 0, 65_535);
  if (host === undefined || port === null) {
    throw new ConfigError("ITSYNCS_LISTEN must be host:port");
  }
  return { host, port };
}

export function parseProxies(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address = "", prefix, ...rest] = entry.split("/");
    const version = isIP(address);
    const family = version === 6 ? "ipv6" : "ipv4";
    const bits = prefix === undefined ? null : wholeNumber(prefix, 0, version === 6 ? 128 : 32);
    if (version === 0 || rest.length > 0 || (prefix !== undefined && bits === null)) {
      throw new ConfigError("ITSYNCS_TRUSTED_PROXIES must list IP addresses or ranges");
    }
    if (bits === null) list.addAddress(address, family);
    else list.addSubnet(address, bits, family);
  }
  return list;
}

const KNOWN = [
  "ITSYNCS_DATA_DIR",
  "ITSYNCS_LISTEN",
  "ITSYNCS_LOG_LEVEL",
  "ITSYNCS_CONTROL_SOCKET",
  "ITSYNCS_VAULTS",
  "ITSYNCS_TRUSTED_PROXIES",
  "ITSYNCS_ALLOWED_HOSTS",
  "ITSYNCS_ALLOW_PLAIN_HTTP",
  "ITSYNCS_PUBLIC_URL",
  "ITSYNCS_WEB_DIR",
  "ITSYNCS_WITHOUT_ADMIN",
  "ITSYNCS_RESET_ADMIN",
  "ITSYNCS_LOG_ADDRESSES",
  "ITSYNCS_TEST_SERVER",
  "ITSYNCS_UPDATE_CHECK",
  "ITSYNCS_UPDATE_CHECK_TEST_URL",
  "ITSYNCS_RUNS_IN",
] as const;
type Variable = (typeof KNOWN)[number];

/** The prefix of the names above. A setting under the product's old name is read too (old-names.ts). */
const SETTING_PREFIX = "ITSYNCS_";

/** One plain sentence for each setting given under the product's old name. */
export function settingWarnings(env: Readonly<Record<string, string | undefined>>): string[] {
  return oldSettingWarnings(env, SETTING_PREFIX);
}

export function loadConfig(given: Readonly<Record<string, string | undefined>>): AppConfig {
  for (const name of Object.keys(given)) {
    const suffix = settingSuffix(name);
    if (suffix !== null && !(KNOWN as readonly string[]).includes(`${SETTING_PREFIX}${suffix}`)) {
      throw new ConfigError(`unknown setting ${name}`);
    }
  }
  const env = settingsUnderOneName(given, SETTING_PREFIX);
  const read = (name: Variable, fallback: string): string => {
    const value = env[name];
    return value === undefined || value === "" ? fallback : value;
  };

  const { host, port } = parseListen(read("ITSYNCS_LISTEN", "0.0.0.0:8080"));
  const logLevel = read("ITSYNCS_LOG_LEVEL", "info");
  if (!(LOG_LEVELS as readonly string[]).includes(logLevel)) {
    throw new ConfigError(`ITSYNCS_LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")}`);
  }
  const vaultsExplicit = env.ITSYNCS_VAULTS !== undefined && env.ITSYNCS_VAULTS.trim() !== "";
  const vaults = listOf(read("ITSYNCS_VAULTS", "notes"));
  if (vaults.length === 0 || !vaults.every(isVaultName) || new Set(vaults).size !== vaults.length) {
    throw new ConfigError(
      "ITSYNCS_VAULTS must list different names of small letters, digits and hyphens",
    );
  }
  const isYes = (name: Variable): boolean => {
    const value = read(name, "no");
    if (value !== "no" && value !== "yes") throw new ConfigError(`${name} must be yes or no`);
    return value === "yes";
  };
  const publicUrl = read("ITSYNCS_PUBLIC_URL", "");
  if (publicUrl !== "" && !isHttpUrl(publicUrl)) {
    throw new ConfigError("ITSYNCS_PUBLIC_URL must be an http or https address");
  }
  const basePath = publicUrl === "" ? "/" : basePathOf(publicUrl);
  const updateCheck = read("ITSYNCS_UPDATE_CHECK", "yes");
  if (!["yes", "no", "on", "off"].includes(updateCheck)) {
    throw new ConfigError("ITSYNCS_UPDATE_CHECK must be yes or no");
  }
  const testUrl = read("ITSYNCS_UPDATE_CHECK_TEST_URL", "");
  if (testUrl !== "" && !isThisMachine(testUrl)) {
    throw new ConfigError(
      "ITSYNCS_UPDATE_CHECK_TEST_URL is for tests and must be an http address on 127.0.0.1",
    );
  }
  const runsIn = read("ITSYNCS_RUNS_IN", "direct");
  if (!isRunsIn(runsIn)) {
    throw new ConfigError(`ITSYNCS_RUNS_IN must be one of ${RUNS_IN.join(", ")}`);
  }
  return {
    dataDir: path.resolve(read("ITSYNCS_DATA_DIR", "/data")),
    host,
    port,
    logLevel: logLevel as LogLevel,
    controlSocket: read("ITSYNCS_CONTROL_SOCKET", DEFAULT_SOCKET),
    vaults,
    vaultsExplicit,
    trustedProxies: parseProxies(listOf(read("ITSYNCS_TRUSTED_PROXIES", ""))),
    allowedHosts: listOf(read("ITSYNCS_ALLOWED_HOSTS", "")).map((name) => name.toLowerCase()),
    allowPlainHttp: isYes("ITSYNCS_ALLOW_PLAIN_HTTP"),
    testServer: isYes("ITSYNCS_TEST_SERVER"),
    publicUrl: publicUrl === "" ? null : publicUrl,
    basePath,
    webDir: path.resolve(read("ITSYNCS_WEB_DIR", DEFAULT_WEB_DIR)),
    withoutAdmin: isYes("ITSYNCS_WITHOUT_ADMIN"),
    resetAdmin: isYes("ITSYNCS_RESET_ADMIN"),
    logAddresses: isYes("ITSYNCS_LOG_ADDRESSES"),
    updateCheck: updateCheck === "yes" || updateCheck === "on",
    updateCheckTestUrl: testUrl === "" ? null : testUrl,
    runsIn,
  };
}

/** The path of an address, with a slash at its end. It is compared with what a client asks for. */
export function basePathOf(address: string): string {
  const { pathname, search, hash } = new URL(address);
  if (search !== "" || hash !== "" || !/^(?:\/[A-Za-z0-9._~-]+)*\/?$/.test(pathname)) {
    throw new ConfigError("ITSYNCS_PUBLIC_URL may have a simple path and nothing after it");
  }
  return pathname.endsWith("/") ? pathname : `${pathname}/`;
}

/** A plain HTTP address on this machine itself, by its number. Nothing else stands in for GitHub. */
function isThisMachine(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const { protocol, hostname, username, password } = new URL(text);
  return protocol === "http:" && hostname === "127.0.0.1" && username === "" && password === "";
}

export function isHttpUrl(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const { protocol, username, password } = new URL(text);
  return (protocol === "https:" || protocol === "http:") && username === "" && password === "";
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type NormalizedPublicUrl =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: "bad-server-address" | "https-required" };

/**
 * Validates and normalizes a public server URL entered in the Admin Center. Bare hostnames default
 * to `https://`. Plain `http://` is accepted only on loopback or when `allowPlainHttp` is enabled.
 */
export function normalizePublicUrl(typed: string, allowPlainHttp = false): NormalizedPublicUrl {
  const bare = typed.trim();
  if (bare === "" || bare.length > 300) return { ok: false, reason: "bad-server-address" };
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(bare) ? bare : `https://${bare}`;
  if (!URL.canParse(candidate)) return { ok: false, reason: "bad-server-address" };
  const parsed = new URL(candidate);
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return { ok: false, reason: "bad-server-address" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "bad-server-address" };
  }
  if (!/^(?:\/[A-Za-z0-9._~-]+)*\/?$/.test(parsed.pathname)) {
    return { ok: false, reason: "bad-server-address" };
  }
  if (
    parsed.protocol === "http:" &&
    !allowPlainHttp &&
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    return { ok: false, reason: "https-required" };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return { ok: true, url: `${parsed.origin}${cleanPath}` };
}

/** Derives a unique, filesystem-safe `VaultId` (`[a-z0-9-]`, max 64 chars) from a display name. */
export function slugifyVaultId(displayName: string, existing: ReadonlySet<string>): VaultId {
  const normalized = displayName
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56)
    .replace(/-+$/g, "");
  const base = normalized === "" ? "vault" : normalized;
  let candidate = base;
  let suffix = 2;
  while (existing.has(candidate) || !isVaultName(candidate)) {
    candidate = `${base}-${suffix++}`;
  }
  return candidate;
}
