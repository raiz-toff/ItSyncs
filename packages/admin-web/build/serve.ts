/**
 * Serves a built folder on this machine, with the headers the server should send.
 *
 *   node packages/admin-web/dist/build/serve.js [demo|web] [port] [path under which it is served]
 */
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HEADERS } from "./policy.js";

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
};

export function serve(folder: string, port: number, under = "/"): Promise<http.Server> {
  const root = fileURLToPath(new URL(`../${folder}/`, import.meta.url));
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost").pathname;
    const name = url.startsWith(under) ? url.slice(under.length) : "missing";
    const file = path.join(root, name === "" ? "index.html" : name);
    try {
      if (!file.startsWith(root)) throw new Error("outside");
      const body = readFileSync(file);
      const type = TYPES[path.extname(file)] ?? "application/octet-stream";
      response.writeHead(200, { ...HEADERS, "content-type": type, "cache-control": "no-store" });
      response.end(body);
    } catch {
      response.writeHead(404, { "content-type": "text/plain" }).end("not found");
    }
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [folder = "demo", port = "4173", under = "/"] = process.argv.slice(2);
  await serve(folder, Number(port), under);
  process.stdout.write(`http://127.0.0.1:${port}${under}\n`);
}
