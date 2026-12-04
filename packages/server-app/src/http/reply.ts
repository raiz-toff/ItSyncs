/** Writing one JSON answer. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";

const gzip = promisify(gzipCallback);
const COMPRESS_FROM_BYTES = 1024;
const LINGER_MS = 1_000;

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

export function acceptsGzip(header: string | undefined): boolean {
  return (header ?? "").split(",").some((part) => {
    const [name = "", ...parameters] = part.split(";").map((text) => text.trim().toLowerCase());
    return name === "gzip" && !parameters.some((text) => /^q=0(?:\.0*)?$/.test(text));
  });
}

export interface ReplyOptions {
  readonly headers?: Readonly<Record<string, string>>;
  /** Never set for an answer that carries a new token. */
  readonly compress?: boolean;
}

export async function reply(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  body: unknown,
  options: ReplyOptions = {},
): Promise<void> {
  if (response.headersSent || response.destroyed) return;
  let bytes: Uint8Array = Buffer.from(JSON.stringify(body), "utf8");
  const headers: Record<string, string | number> = { ...HEADERS, ...options.headers };
  if (options.compress === true) {
    headers.vary = "accept-encoding";
    const wanted = acceptsGzip(request.headers["accept-encoding"] as string | undefined);
    if (wanted && bytes.length >= COMPRESS_FROM_BYTES) {
      bytes = await gzip(bytes);
      headers["content-encoding"] = "gzip";
    }
  }
  if (response.headersSent || response.destroyed) return;
  headers["content-length"] = bytes.length;
  // A body left unread would be taken for the next request, so the connection ends instead.
  if (!request.complete) headers.connection = "close";
  response.writeHead(status, headers);
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  if (request.complete) {
    response.end(bytes);
    return;
  }
  // Ending the connection while the client still sends could reset it before the answer arrives, so
  // what it sends is thrown away for a moment first.
  response.write(bytes);
  const finish = (): void => {
    clearTimeout(timer);
    response.end(() => request.destroy());
  };
  const timer = setTimeout(finish, LINGER_MS);
  request.once("end", finish).once("close", finish).resume();
}

/** The edge refused: the machine never saw the request. */
export function refuse(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  error: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<void> {
  const retry: Record<string, string> = [429, 503, 507].includes(status)
    ? { "retry-after": "5" }
    : {};
  return reply(request, response, status, { error }, { headers: { ...retry, ...headers } });
}
