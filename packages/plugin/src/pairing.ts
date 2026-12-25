/**
 * Pairing with a server: the address, the code, and the one request that exchanges the code for this
 * device's token. The code and the token are in no log and in no message.
 */
import type { RequestUrlLike } from "@obsidockd/plugin-host";
import {
  decodeCapabilitiesResponse,
  defaultVersionRegistry,
  isWellFormedString,
  PROTOCOL_VERSION_CURRENT,
  parseMessageText,
} from "@obsidockd/protocol";
import type { PairingProblem } from "@obsidockd/ui";

const LOCAL = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

export type AddressAnswer =
  | { readonly ok: true; readonly address: string; readonly shown: string }
  | { readonly ok: false; readonly problem: "not-found" | "not-secure" };

/**
 * The address without a slash at the end. A name alone means HTTPS. Plain HTTP is taken for this
 * computer only: anywhere else the token would travel where others can read it (constitution VIII).
 */
export function parseAddress(typed: string): AddressAnswer {
  const bare = typed.trim().replace(/\/+$/, "");
  const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(bare) ? bare : `https://${bare}`;
  const match =
    /^(https?):\/\/([a-z0-9.-]+|\[[0-9a-f:.]+\])(:\d{1,5})?(\/[A-Za-z0-9._~/-]*)?$/i.exec(full);
  if (match === null) return { ok: false, problem: "not-found" };
  const scheme = (match[1] as string).toLowerCase();
  const host = (match[2] as string).toLowerCase();
  if (scheme === "http" && !LOCAL.test(host)) return { ok: false, problem: "not-secure" };
  const address = `${scheme}://${host}${match[3] ?? ""}${match[4] ?? ""}`;
  return { ok: true, address, shown: `${host}${match[3] ?? ""}` };
}

/** The values of a pairing link, or null when it is not one. */
export function parseLink(
  params: Readonly<Record<string, string>>,
): { readonly address: string; readonly code: string } | null {
  const { server, code } = params;
  if (server === undefined || code === undefined || !codeReadable(code)) return null;
  return server.length > 300 ? null : { address: server, code: code.trim() };
}

function readQueryParams(query: string): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const part of query.split("&")) {
    if (part === "") continue;
    const eq = part.indexOf("=");
    const rawKey = eq < 0 ? part : part.slice(0, eq);
    const rawVal = eq < 0 ? "" : part.slice(eq + 1);
    try {
      const key = decodeURIComponent(rawKey.replace(/\+/g, " "));
      if (!(key in out)) out[key] = decodeURIComponent(rawVal.replace(/\+/g, " "));
    } catch {
      // Malformed percent-encoding is ignored.
    }
  }
  return out;
}

/**
 * Extracts `{ address, code }` when a full `obsidian://itsyncs?server=...&code=...` deep link (or
 * an `https://...?code=...` / `?server=...&code=...` link) is pasted or scanned.
 */
export function parseLinkText(
  raw: string,
): { readonly address: string; readonly code: string } | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > 1000) return null;
  const withoutHash = trimmed.split("#", 1)[0] ?? "";
  const queryStart = withoutHash.indexOf("?");
  if (queryStart >= 0) {
    const before = withoutHash.slice(0, queryStart);
    const params = readQueryParams(withoutHash.slice(queryStart + 1));
    if (params.server !== undefined && params.code !== undefined) return parseLink(params);
    if (params.code !== undefined && /^https?:\/\//i.test(before)) {
      return parseLink({ server: before.replace(/\/+$/, ""), code: params.code });
    }
  } else if (withoutHash.includes("server=") && withoutHash.includes("code=")) {
    return parseLink(readQueryParams(withoutHash));
  }
  return null;
}

/** The server takes 8 to 128 characters. Spaces and hyphens are for reading. */
export function codeReadable(code: string): boolean {
  const bare = code.trim();
  return (
    /^[0-9A-Za-z -]+$/.test(bare) && bare.replace(/[\s-]/g, "").length >= 8 && bare.length <= 128
  );
}

/** How long an answer is waited for. `requestUrl` has no timeout of its own. */
export const PAIRING_TIMEOUT_MS = 20_000;

export interface PairingPorts {
  readonly request: RequestUrlLike;
  online(): boolean;
  setTimer(run: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}

export interface Refusal {
  readonly ok: false;
  readonly problem: PairingProblem;
  /** For support: a fixed word or a status, never an answer's text. */
  readonly code: string;
}

type Answer = { readonly status: number; readonly text: string };

async function post(ports: PairingPorts, url: string, body: unknown): Promise<Answer | Refusal> {
  let timer: unknown = null;
  const late = new Promise<Refusal>((resolve) => {
    timer = ports.setTimer(
      () => resolve({ ok: false, problem: "not-found", code: "no-answer" }),
      PAIRING_TIMEOUT_MS,
    );
  });
  const sent = (async (): Promise<Answer | Refusal> => {
    try {
      const { status, text } = await ports.request({
        url,
        method: "POST",
        contentType: "application/json",
        headers: {},
        body: JSON.stringify(body),
        throw: false,
      });
      return { status, text };
    } catch (error) {
      return failure(error, ports.online());
    }
  })();
  try {
    return await Promise.race([sent, late]);
  } finally {
    ports.clearTimer(timer);
  }
}

/** What a failure of the transport means, as far as the platform's words tell (X9). */
function failure(error: unknown, online: boolean): Refusal {
  if (!online) return { ok: false, problem: "no-network", code: "offline" };
  const words =
    error instanceof Error
      ? `${error.name} ${error.message}`
      : typeof error === "string"
        ? error
        : typeof error === "object" && error !== null
          ? String(
              (error as { message?: unknown; code?: unknown }).message ??
                (error as { code?: unknown }).code ??
                "",
            )
          : "";
  return /cert|ssl|tls|trust anchor|pkix|handshake|app transport security|sec_error|err_cert/i.test(
    words,
  )
    ? { ok: false, problem: "certificate", code: "certificate" }
    : { ok: false, problem: "not-found", code: "unreachable" };
}

const REFUSED: Readonly<Record<string, PairingProblem>> = {
  "code-invalid": "code-wrong",
  "code-used": "code-used",
  // Today's server says "code-invalid" of a code that has expired, so that nobody can tell codes apart.
  "code-expired": "code-expired",
  "too-many-tries": "too-many-tries",
  "https-required": "not-secure",
  malformed: "code-wrong",
  // Too many requests from this address. The code is still good.
  "rate-limited": "rate-limited",
  "too-many-in-flight": "rate-limited",
  "setup-first": "setup-first",
  starting: "server-paused",
  stopping: "server-paused",
  "unknown-host": "not-found",
};

function refusalOf({ status, text }: Answer): Refusal {
  const parsed = parseMessageText(text);
  const said =
    parsed.ok && typeof parsed.value === "object" && parsed.value !== null
      ? (parsed.value as { error?: unknown }).error
      : undefined;
  if (typeof said === "string" && Object.hasOwn(REFUSED, said)) {
    return { ok: false, problem: REFUSED[said] as PairingProblem, code: said };
  }
  const code = `status-${status}`;
  if (status >= 500) return { ok: false, problem: "server-paused", code };
  return { ok: false, problem: "not-our-server", code };
}

export interface ServerFacts {
  readonly ok: true;
  readonly protocolVersion: number;
  readonly chunkSize: number;
}

/** Asks what the server can do. It names no vault, no device and no code. */
export async function askServer(
  ports: PairingPorts,
  address: string,
): Promise<ServerFacts | Refusal> {
  const answer = await post(ports, `${address}/sync/capabilities`, {
    kind: "capabilities",
    version: PROTOCOL_VERSION_CURRENT,
  });
  if ("ok" in answer) return answer;
  if (answer.status !== 200) return refusalOf(answer);
  const parsed = parseMessageText(answer.text);
  const decoded = parsed.ok ? decodeCapabilitiesResponse(parsed.value) : parsed;
  if (!decoded.ok) return { ok: false, problem: "not-our-server", code: "unreadable" };
  const { currentVersion, previousVersion, chunkSize } = decoded.value;
  const ours = defaultVersionRegistry().supportedVersions();
  const shared = [currentVersion, previousVersion].find((v) => v !== null && ours.includes(v));
  if (shared === undefined || shared === null) {
    return { ok: false, problem: "version", code: `server-${currentVersion}` };
  }
  return { ok: true, protocolVersion: shared, chunkSize };
}

export interface Paired {
  readonly ok: true;
  readonly device: string;
  readonly vault: string;
  readonly token: string;
  readonly testServer: boolean;
  /** The name the server gave it: with a number when another device has the asked one. */
  readonly name: string | null;
}

export interface PairingRequest {
  readonly address: string;
  readonly code: string;
  readonly deviceName: string;
  readonly platform: string;
  readonly pluginVersion: string;
  /** The device this vault was at the same server before, which the new one takes the place of. */
  readonly replaces?: string | null;
}

/** Uses the code up. Only an answer with everything in it counts as paired. */
export async function pairWith(
  ports: PairingPorts,
  { address, code, deviceName, platform, pluginVersion, replaces = null }: PairingRequest,
): Promise<Paired | Refusal> {
  if (!isWellFormedString(deviceName)) return { ok: false, problem: "unknown", code: "name" };
  const answer = await post(ports, `${address}/pair`, {
    code: code.trim(),
    deviceName: deviceName.trim().slice(0, 100),
    platform,
    pluginVersion,
    ...(replaces === null ? {} : { replaces }),
  });
  if ("ok" in answer) return answer;
  if (answer.status !== 200) return refusalOf(answer);
  const parsed = parseMessageText(answer.text);
  const value = (parsed.ok ? parsed.value : null) as Record<string, unknown> | null;
  const device = value?.device;
  const vault = value?.vault;
  const token = value?.token;
  const word = (x: unknown): x is string =>
    typeof x === "string" && x.length > 0 && x.length <= 512 && /^[!-~]+$/.test(x);
  if (!word(device) || !word(vault) || !word(token)) {
    return { ok: false, problem: "not-our-server", code: "unreadable" };
  }
  // An older server says no name: then it is the one that was asked for.
  const name =
    typeof value?.name === "string" && isWellFormedString(value.name) ? value.name : null;
  return {
    ok: true,
    device,
    vault,
    token,
    testServer: value?.testServer === true,
    name: name === null || name.trim() === "" ? null : name.slice(0, 100),
  };
}
