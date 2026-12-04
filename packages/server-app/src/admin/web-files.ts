/**
 * The page's own files. They are read once, at start, from one folder, and only what was read then is
 * ever served, so no path a client names reaches the disk.
 *
 * A file the page names is also served under a name with its hash, which a browser may keep for a
 * year. The page itself is asked for each time, and answered with 304 while it is the same.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { acceptsGzip } from "../http/reply.js";

const TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};
const PACKED = new Set([".css", ".html", ".js", ".svg", ".txt", ".webmanifest"]);
const NAME = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const INDEX = "index.html";

/** The page loads its own files alone, and runs no script and no style written into it. */
const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** With every answer to a browser. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

export const PAGE_HEADERS: Readonly<Record<string, string>> = {
  ...SECURITY_HEADERS,
  "content-security-policy": PAGE_POLICY,
};

export const DATA_POLICY = "default-src 'none'; frame-ancestors 'none'";

/** For an answer that is no page. */
export const DATA_HEADERS: Readonly<Record<string, string>> = {
  ...SECURITY_HEADERS,
  "content-security-policy": DATA_POLICY,
};

/** Sent only over HTTPS, as the standard wants it. */
export const HSTS: Readonly<Record<string, string>> = {
  "strict-transport-security": "max-age=31536000",
};

interface WebFile {
  readonly type: string;
  readonly bytes: Buffer;
  readonly packed: Buffer | null;
  readonly tag: string;
  /** Its name holds its hash, so what is under it never changes. */
  readonly lasting: boolean;
}

const hashOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function fileOf(name: string, bytes: Buffer, lasting: boolean): WebFile {
  const extension = path.extname(name);
  const packed = PACKED.has(extension) && bytes.length >= 1024 ? gzipSync(bytes) : null;
  return {
    type: TYPES[extension] ?? "application/octet-stream",
    bytes,
    packed: packed !== null && packed.length < bytes.length ? packed : null,
    // Weak, because the packed bytes have the same one.
    tag: `W/"${hashOf(bytes).slice(0, 32)}"`,
    lasting,
  };
}

export class WebFiles {
  readonly #files = new Map<string, WebFile>();
  readonly #page: string;
  #drawn: { readonly set: string | null; readonly file: WebFile } | null = null;

  private constructor(files: ReadonlyMap<string, Buffer>, page: string) {
    let html = page;
    for (const [name, bytes] of files) {
      if (name === INDEX) continue;
      this.#files.set(name, fileOf(name, bytes, false));
      if (!html.includes(`"./${name}"`)) continue;
      const extension = path.extname(name);
      const hashed = `${name.slice(0, -extension.length)}.${hashOf(bytes).slice(0, 16)}${extension}`;
      this.#files.set(hashed, fileOf(hashed, bytes, true));
      html = html.replaceAll(`"./${name}"`, `"./${hashed}"`);
    }
    this.#page = html;
  }

  /** The page in this folder, or null when there is none. */
  static read(folder: string): WebFiles | null {
    const files = new Map<string, Buffer>();
    try {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (!entry.isFile() || !NAME.test(entry.name)) continue;
        if (TYPES[path.extname(entry.name)] === undefined) continue;
        const bytes = readFileSync(path.join(folder, entry.name));
        if (bytes.length <= MAX_FILE_BYTES) files.set(entry.name, bytes);
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw cause;
    }
    const page = files.get(INDEX)?.toString("utf8");
    return page === undefined ? null : new WebFiles(files, page);
  }

  has(name: string): boolean {
    return name === "" || name === INDEX || this.#files.has(name);
  }

  /** `set` is the colour set for everybody who has chosen none. It is known to be one word. */
  serve(
    request: IncomingMessage,
    response: ServerResponse,
    name: string,
    set: string | null,
    https: boolean,
  ): void {
    const file = name === "" || name === INDEX ? this.#index(set) : this.#files.get(name);
    if (file === undefined) throw new Error("no such file");
    const headers: Record<string, string | number> = {
      ...PAGE_HEADERS,
      ...(https ? HSTS : {}),
      "cache-control": file.lasting ? "public, max-age=31536000, immutable" : "no-cache",
      etag: file.tag,
      vary: "accept-encoding",
    };
    const known = (request.headers["if-none-match"] ?? "").split(",").map((tag) => tag.trim());
    if (known.includes(file.tag)) {
      response.writeHead(304, headers).end();
      return;
    }
    const wanted = acceptsGzip(request.headers["accept-encoding"] as string | undefined);
    const packed = wanted ? file.packed : null;
    if (packed !== null) headers["content-encoding"] = "gzip";
    const bytes = packed ?? file.bytes;
    headers["content-type"] = file.type;
    headers["content-length"] = bytes.length;
    response.writeHead(200, headers);
    response.end(request.method === "HEAD" ? undefined : bytes);
  }

  #index(set: string | null): WebFile {
    if (this.#drawn?.set !== set || this.#drawn === null) {
      const html =
        set === null
          ? this.#page
          : this.#page.replace("<html ", `<html data-default-set="${set}" `);
      this.#drawn = { set, file: fileOf(INDEX, Buffer.from(html, "utf8"), false) };
    }
    return this.#drawn.file;
  }
}
