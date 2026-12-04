/**
 * Who a request came from, and whether it came over HTTPS (constitution, Principle VIII).
 *
 * Forwarded headers are believed only from a proxy the owner marked as trusted. A request counts as
 * HTTPS only from such a proxy with `X-Forwarded-Proto: https`. A request from this machine itself
 * is also accepted, unless it was forwarded, because it crossed no network.
 */
import type { IncomingHttpHeaders } from "node:http";
import { type BlockList, isIP } from "node:net";

export interface Origin {
  readonly address: string;
  readonly secure: boolean;
}

const FORWARDED = ["forwarded", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "via"];

export function plainAddress(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return mapped?.[1] ?? address;
}

function isLoopback(address: string): boolean {
  return address === "::1" || /^127\.\d+\.\d+\.\d+$/.test(address);
}

export function isListed(list: BlockList, address: string): boolean {
  const version = isIP(address);
  return version !== 0 && list.check(address, version === 6 ? "ipv6" : "ipv4");
}

function headerText(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(",") : (value ?? "");
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Whether a browser on this machine itself asks for a name that is not this machine's. A name that
 * was turned to this address (DNS rebinding) opens nothing. Behind a proxy the proxy answers for it.
 */
export function isForeignName(
  host: string,
  config: { readonly allowedHosts: readonly string[]; readonly publicUrl: string | null },
): boolean {
  const known =
    LOCAL_HOSTS.has(host) ||
    config.allowedHosts.includes(host) ||
    (config.publicUrl !== null && new URL(config.publicUrl).hostname === host);
  return !known;
}

/** The path without the folder the server is in, for a proxy that leaves it on. */
export function withoutBase(url: string, base: string): string {
  return base !== "/" && url.startsWith(base) ? url.slice(base.length - 1) : url;
}

export function originOf(
  remoteAddress: string | undefined,
  headers: IncomingHttpHeaders,
  trusted: BlockList,
): Origin {
  const peer = plainAddress(remoteAddress ?? "");
  if (!isListed(trusted, peer)) {
    const forwarded = FORWARDED.some((name) => headers[name] !== undefined);
    return { address: peer, secure: isLoopback(peer) && !forwarded };
  }
  const secure = headerText(headers["x-forwarded-proto"]).trim().toLowerCase() === "https";
  // The nearest address that is not itself a trusted proxy. Anything before it is the client's word.
  const chain = headerText(headers["x-forwarded-for"])
    .split(",")
    .map((part) => plainAddress(part.trim()))
    .reverse();
  for (const address of chain) {
    if (isIP(address) === 0) break;
    if (!isListed(trusted, address)) return { address, secure };
  }
  return { address: peer, secure };
}

/** The host name a request names, without its port. */
export function hostName(header: string | undefined): string {
  const host = (header ?? "").toLowerCase();
  return /^\[[^\]]*\]/.exec(host)?.[0] ?? host.split(":")[0] ?? "";
}

/** The bearer token, or null for anything else. The machine then answers as for no token. */
export function bearerToken(header: string | undefined): string | null {
  return /^Bearer ([A-Za-z0-9_-]{1,256})$/i.exec(header ?? "")?.[1] ?? null;
}
