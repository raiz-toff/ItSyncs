import path from "node:path";
import { isMit, loadWorkspace } from "../boundaries/packages.js";
import { exists, isRecord, readJson } from "../fs-util.js";
import { CheckError, type Violation } from "../report.js";

export const ALLOWED_LICENCES = [
  "MIT",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "Apache-2.0",
  "0BSD",
  "Unlicense",
] as const;

export interface LicenceResult {
  ok: boolean;
  reason: string;
}

const COPYLEFT = /(?:^|[^A-Za-z])(?:A|L|E)?GPL|MPL|EUPL|CDDL|EPL|OSL|SSPL|CPL|CC-BY-SA|Sleepycat/i;

type Node =
  | { kind: "id"; id: string }
  | { kind: "with"; id: string; exception: string }
  | { kind: "and" | "or"; left: Node; right: Node };

function tokenizeSpdx(text: string): string[] | undefined {
  const tokens: string[] = [];
  const re = /\s*(\(|\)|[A-Za-z0-9.+:-]+)/y;
  let pos = 0;
  while (pos < text.length) {
    if (/^\s*$/.test(text.slice(pos))) break;
    re.lastIndex = pos;
    const m = re.exec(text);
    if (!m) return undefined;
    tokens.push(m[1] as string);
    pos = re.lastIndex;
  }
  return tokens;
}

function parseSpdx(text: string): Node | undefined {
  const tokens = tokenizeSpdx(text);
  if (!tokens || tokens.length === 0) return undefined;
  let i = 0;
  const op = (word: string): boolean => tokens[i]?.toUpperCase() === word;
  const atom = (): Node | undefined => {
    const t = tokens[i];
    if (t === undefined) return undefined;
    if (t === "(") {
      i++;
      const inner = or();
      if (!inner || tokens[i] !== ")") return undefined;
      i++;
      return inner;
    }
    if (t === ")" || ["AND", "OR", "WITH"].includes(t.toUpperCase())) return undefined;
    i++;
    if (op("WITH")) {
      i++;
      const exception = tokens[i];
      if (exception === undefined) return undefined;
      i++;
      return { kind: "with", id: t, exception };
    }
    return { kind: "id", id: t };
  };
  const and = (): Node | undefined => {
    let left = atom();
    while (left && op("AND")) {
      i++;
      const right = atom();
      if (!right) return undefined;
      left = { kind: "and", left, right };
    }
    return left;
  };
  const or = (): Node | undefined => {
    let left = and();
    while (left && op("OR")) {
      i++;
      const right = and();
      if (!right) return undefined;
      left = { kind: "or", left, right };
    }
    return left;
  };
  const tree = or();
  return tree && i === tokens.length ? tree : undefined;
}

function evalNode(n: Node): LicenceResult {
  switch (n.kind) {
    case "id":
      if ((ALLOWED_LICENCES as readonly string[]).includes(n.id)) return { ok: true, reason: n.id };
      return {
        ok: false,
        reason: COPYLEFT.test(n.id)
          ? `copyleft licence ${n.id}`
          : `licence ${n.id} is not on the allow-list`,
      };
    case "with":
      return { ok: false, reason: `${n.id} WITH ${n.exception}: exceptions are not allowed` };
    case "or": {
      const l = evalNode(n.left);
      const r = evalNode(n.right);
      return l.ok || r.ok
        ? { ok: true, reason: `${l.reason} OR ${r.reason}` }
        : { ok: false, reason: `neither side passes (${l.reason}; ${r.reason})` };
    }
    case "and": {
      const l = evalNode(n.left);
      const r = evalNode(n.right);
      if (l.ok && r.ok) return { ok: true, reason: `${l.reason} AND ${r.reason}` };
      return { ok: false, reason: !l.ok ? l.reason : r.reason };
    }
  }
}

/** Evaluates a `license` field against the allow-list. */
export function evaluateLicence(field: unknown): LicenceResult {
  if (typeof field !== "string" || field.trim() === "") {
    return { ok: false, reason: "licence is missing or empty" };
  }
  const text = field.trim();
  if (text.toUpperCase() === "UNLICENSED") return { ok: false, reason: "licence is UNLICENSED" };
  if (/^SEE LICEN[SC]E IN\b/i.test(text)) return { ok: false, reason: `licence is "${text}"` };
  const tree = parseSpdx(text);
  if (!tree) return { ok: false, reason: `licence "${text}" is not a valid SPDX expression` };
  return evalNode(tree);
}

export interface ScopePackage {
  /** Name, or the lockfile key when the lock does not name it. */
  name: string;
  version: string | undefined;
  /** Key in `package-lock.json`, which is also its directory below the root. */
  key: string;
  lockLicence: unknown;
  resolved: string | undefined;
  integrity: string | undefined;
  /** MIT workspace packages are scanned for WASM but not evaluated for a licence. */
  workspace: boolean;
}

function nameFromKey(key: string): string {
  const i = key.lastIndexOf("node_modules/");
  return i === -1 ? key : key.slice(i + "node_modules/".length);
}

function resolveDep(
  lock: Record<string, unknown>,
  fromKey: string,
  name: string,
): string | undefined {
  let base = fromKey;
  for (;;) {
    const candidate = base ? `${base}/node_modules/${name}` : `node_modules/${name}`;
    if (candidate in lock) return candidate;
    if (base === "") return undefined;
    const i = base.lastIndexOf("node_modules/");
    base = i <= 0 ? "" : base.slice(0, i - 1);
  }
}

/** Walks the lockfile from every MIT workspace package through dependencies, optionalDependencies and peerDependencies. */
export function collectScope(root: string): ScopePackage[] {
  const lockFile = path.join(root, "package-lock.json");
  if (!exists(lockFile)) throw new CheckError("package-lock.json is missing; run npm install");
  const lockJson = readJson(lockFile);
  if (!isRecord(lockJson) || !isRecord(lockJson.packages)) {
    throw new CheckError(
      "package-lock.json has no packages map (lockfile version 2 or 3 is required)",
    );
  }
  const lock = lockJson.packages;
  const result: ScopePackage[] = [];
  const seen = new Set<string>();
  const queue: string[] = [];
  for (const ws of loadWorkspace(root).filter(isMit)) {
    result.push({
      name: ws.name,
      version: undefined,
      key: ws.relDir,
      lockLicence: ws.license,
      resolved: undefined,
      integrity: undefined,
      workspace: true,
    });
    queue.push(ws.relDir);
    seen.add(ws.relDir);
  }
  while (queue.length > 0) {
    const key = queue.shift() as string;
    let entry = lock[key];
    if (!isRecord(entry)) {
      // A workspace package whose lock entry is missing: fall back to its package.json.
      entry = readJson(path.join(root, key, "package.json"));
    }
    const record = entry as Record<string, unknown>;
    const meta = isRecord(record.peerDependenciesMeta) ? record.peerDependenciesMeta : {};
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
      const deps = record[field];
      if (!isRecord(deps)) continue;
      for (const name of Object.keys(deps)) {
        const depKey = resolveDep(lock, key, name);
        if (depKey === undefined) {
          const optional =
            field === "optionalDependencies" ||
            (isRecord(meta[name]) && (meta[name] as Record<string, unknown>).optional === true);
          if (optional) continue;
          throw new CheckError(`package-lock.json has no entry for ${name}, required by ${key}`);
        }
        if (seen.has(depKey)) continue;
        seen.add(depKey);
        const dep = lock[depKey] as Record<string, unknown>;
        if (dep.link === true) continue; // a workspace package, covered by its own rules
        result.push({
          name: typeof dep.name === "string" ? dep.name : nameFromKey(depKey),
          version: typeof dep.version === "string" ? dep.version : undefined,
          key: depKey,
          lockLicence: dep.license,
          resolved: typeof dep.resolved === "string" ? dep.resolved : undefined,
          integrity: typeof dep.integrity === "string" ? dep.integrity : undefined,
          workspace: false,
        });
        queue.push(depKey);
      }
    }
  }
  return result;
}

/** Evaluates the licence of every third-party package in scope. `installed` gives its package.json when present. */
export function checkLicenceTerms(
  scope: readonly ScopePackage[],
  installedManifest: (p: ScopePackage) => Record<string, unknown> | undefined,
): Violation[] {
  const out: Violation[] = [];
  for (const p of scope) {
    if (p.workspace) continue;
    const label = `${p.key}`;
    const manifest = installedManifest(p);
    if (manifest !== undefined) {
      const installed = manifest.license;
      if (installed !== p.lockLicence) {
        out.push({
          file: label,
          rule: "licences",
          reason: `lockfile licence ${JSON.stringify(p.lockLicence)} differs from the installed package.json licence ${JSON.stringify(installed)}`,
        });
        continue;
      }
    }
    const r = evaluateLicence(p.lockLicence);
    if (!r.ok) out.push({ file: label, rule: "licences", reason: `${p.name}: ${r.reason}` });
  }
  return out;
}
