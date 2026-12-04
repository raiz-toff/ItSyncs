import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { exists, isRecord, readJson, toPosix, walk } from "../fs-util.js";
import { CheckError, type Violation } from "../report.js";
import { checkLicenceTerms, collectScope, type ScopePackage } from "./spdx.js";
import { readTarball } from "./tar.js";
import { checkWasmFile, loadManifest } from "./wasm.js";

export interface LicenceOptions {
  /** Downloads a tarball. The default uses the global `fetch`. */
  fetchTarball?: (url: string) => Promise<Uint8Array>;
}

async function defaultFetch(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new CheckError(`cannot fetch ${url}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

function integrityMatches(data: Uint8Array, integrity: string): boolean {
  for (const part of integrity.split(/\s+/)) {
    const m = /^(sha(?:256|384|512))-(.+)$/.exec(part);
    if (
      m &&
      createHash(m[1] as string)
        .update(data)
        .digest("base64") === m[2]
    )
      return true;
  }
  return false;
}

interface Content {
  manifest?: Record<string, unknown>;
  files: { rel: string; data: Uint8Array }[];
}

async function load(
  root: string,
  p: ScopePackage,
  options: LicenceOptions,
): Promise<Content | Violation> {
  const dir = path.join(root, p.key);
  if (exists(dir)) {
    const pj = path.join(dir, "package.json");
    const manifest = exists(pj) ? readJson(pj) : undefined;
    const files = walk(dir, { skipDirs: ["node_modules", ".git"] }).map((f) => ({
      rel: toPosix(path.relative(dir, f)),
      data: readFileSync(f),
    }));
    return { manifest: isRecord(manifest) ? manifest : undefined, files };
  }
  if (p.workspace) throw new CheckError(`workspace package directory ${p.key} is missing`);
  if (!p.resolved || !p.integrity) {
    throw new CheckError(
      `${p.key} is not installed and the lockfile has no resolved URL and integrity to fetch it`,
    );
  }
  const data = await (options.fetchTarball ?? defaultFetch)(p.resolved);
  if (!integrityMatches(data, p.integrity)) {
    return {
      file: p.key,
      rule: "licences",
      reason: "the fetched tarball does not match the lockfile integrity hash",
    };
  }
  const files = readTarball(data).map((f) => ({
    rel: f.path.replace(/^[^/]+\//, ""),
    data: f.data,
  }));
  const pj = files.find((f) => f.rel === "package.json");
  let manifest: Record<string, unknown> | undefined;
  if (pj) {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(pj.data));
    manifest = isRecord(parsed) ? parsed : undefined;
  }
  return { manifest, files };
}

/** The `licences` check: allow-list for third-party packages in scope, and WASM manifest matching. */
export async function checkLicences(
  root: string,
  options: LicenceOptions = {},
): Promise<Violation[]> {
  const scope = collectScope(root);
  const manifest = loadManifest(path.join(root, "licences", "wasm-manifest.json"));
  const loaded = new Map<string, Content>();
  const out: Violation[] = [];
  for (const p of scope) {
    const c = await load(root, p, options);
    if ("reason" in c) out.push(c);
    else loaded.set(p.key, c);
  }
  out.push(
    ...checkLicenceTerms(
      scope.filter((p) => loaded.has(p.key)),
      (p) => loaded.get(p.key)?.manifest,
    ),
  );
  for (const p of scope) {
    const c = loaded.get(p.key);
    if (!c) continue;
    for (const f of c.files) {
      out.push(...checkWasmFile(p.name, f.rel, f.data, manifest, `${p.key}/${f.rel}`));
    }
  }
  return out;
}
