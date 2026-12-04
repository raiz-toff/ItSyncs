import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exists, isRecord, readJson, relPath } from "../fs-util.js";
import { CheckError, type Violation } from "../report.js";
import {
  B8_IDENTIFIERS,
  constructorAccess,
  declareValues,
  type Finding,
  forbiddenGlobals,
  importSpecifiers,
  isNodeBuiltin,
  nonLiteralDynamicImports,
  packageNameOf,
  parse,
  tripleSlash,
} from "../scanner/rules.js";
import {
  type BoundaryConfig,
  DEFAULT_CONFIG,
  isMit,
  loadWorkspace,
  sourceFiles,
  type WorkspacePackage,
} from "./packages.js";

const FORBIDDEN_LIBS = /^(dom|webworker|scripthost)/i;

/** B5: the source tsconfig sets `types: []` and a `lib` without DOM or WebWorker. */
export function checkTsconfig(root: string, pkg: WorkspacePackage): Violation[] {
  const file = path.join(pkg.dir, "tsconfig.json");
  const rel = relPath(root, file);
  if (!exists(file))
    return [{ file: rel, rule: "B5", reason: "the source tsconfig.json is missing" }];
  const config = readJson(file, true);
  const options =
    isRecord(config) && isRecord(config.compilerOptions) ? config.compilerOptions : {};
  const out: Violation[] = [];
  if (!Array.isArray(options.types) || options.types.length !== 0) {
    out.push({ file: rel, rule: "B5", reason: "compilerOptions.types must be set to []" });
  }
  if (!Array.isArray(options.lib)) {
    out.push({
      file: rel,
      rule: "B5",
      reason: "compilerOptions.lib must be set, without DOM or WebWorker",
    });
  } else {
    for (const lib of options.lib) {
      if (FORBIDDEN_LIBS.test(String(lib))) {
        out.push({ file: rel, rule: "B5", reason: `compilerOptions.lib includes ${String(lib)}` });
      }
    }
  }
  return out;
}

/** Whether a TypeScript `lib.<name>.d.ts` file is selected by the configured `lib`. */
export function libSelected(fileName: string, libs: readonly string[]): boolean {
  const m = /^lib\.(.+)\.d\.ts$/.exec(fileName);
  if (!m) return false;
  const name = (m[1] as string).toLowerCase();
  if (name === "decorators" || name === "decorators.legacy") return true;
  const year = (n: string): number | undefined => {
    const y = /^es(\d+)(?:\.|$)/.exec(n);
    return y ? Number(y[1]) : undefined;
  };
  const fileYear = year(name);
  for (const raw of libs) {
    const lib = String(raw).toLowerCase();
    if (lib === "esnext" && name.startsWith("es")) return true;
    if (/^es(\d+)$/.test(lib)) {
      const limit = Number(lib.slice(2));
      if (fileYear !== undefined && fileYear <= limit) return true;
    } else if (lib === name) return true;
  }
  return false;
}

export interface AuditContext {
  root: string;
  pkg: WorkspacePackage;
  packages: readonly WorkspacePackage[];
  libs: readonly string[];
}

const NM = "/node_modules/";

/** Classifies each file of the compiled program (B6). Paths are absolute with forward slashes. */
export function auditListedFiles(files: readonly string[], ctx: AuditContext): Violation[] {
  const out: Violation[] = [];
  const cfg = `${ctx.pkg.relDir}/tsconfig.json`;
  const own = `${ctx.pkg.dir.split(path.sep).join("/")}/`;
  const allowedMit = ctx.packages.filter((p) => isMit(p) && p.name in ctx.pkg.deps.dependencies);
  const allowedDirs = allowedMit.map((p) => `${p.dir.split(path.sep).join("/")}/`);
  const allowedNames = new Set([
    ...allowedMit.map((p) => p.name),
    ...Object.keys(ctx.pkg.deps.dependencies),
  ]);
  for (const f of files) {
    const rel = f.startsWith(own) ? f.slice(own.length) : undefined;
    if (rel !== undefined && !rel.includes("node_modules/")) continue;
    if (f.includes(`${NM}@types/node/`)) {
      out.push({ file: cfg, rule: "B6", reason: `the program includes @types/node (${f})` });
      continue;
    }
    if (allowedDirs.some((d) => f.startsWith(d))) continue;
    const idx = f.lastIndexOf(NM);
    if (idx !== -1) {
      const after = f.slice(idx + NM.length);
      const name = packageNameOf(after);
      if (name === "typescript" || name.startsWith("@typescript/")) {
        const base = path.posix.basename(f);
        if (libSelected(base, ctx.libs)) continue;
        out.push({
          file: cfg,
          rule: "B6",
          reason: `the program includes ${base}, which the configured lib does not select`,
        });
        continue;
      }
      if (allowedNames.has(name)) continue;
      out.push({
        file: cfg,
        rule: "B6",
        reason: `the program includes a file of ${name}, which is not in dependencies (${f})`,
      });
      continue;
    }
    if (f.startsWith("bundled:///libs/")) {
      if (libSelected(path.posix.basename(f), ctx.libs)) continue;
    }
    out.push({
      file: cfg,
      rule: "B6",
      reason: `the program includes a file outside the allowed packages (${f})`,
    });
  }
  return out;
}

/** Finds the TypeScript compiler script, looking in the repository first and then next to this check. */
export function findTsc(root: string): string {
  const starts = [root, path.dirname(fileURLToPath(import.meta.url))];
  for (const start of starts) {
    let dir = path.resolve(start);
    for (;;) {
      const candidate = path.join(dir, "node_modules", "typescript", "bin", "tsc");
      if (exists(candidate)) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  throw new CheckError("cannot find node_modules/typescript/bin/tsc; run npm ci");
}

/** Runs `tsc --listFilesOnly` on a project and returns the real path of every listed file. */
export function listProgramFiles(tsc: string, project: string): string[] {
  const r = spawnSync(process.execPath, [tsc, "--listFilesOnly", "-p", project], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw new CheckError(`cannot run tsc: ${r.error.message}`);
  const files = r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("/") || /^[A-Za-z]:[\\/]/.test(l) || l.startsWith("bundled:///"));
  if (files.length === 0) {
    throw new CheckError(
      `tsc listed no files for ${project}: ${(r.stdout + r.stderr).trim().slice(0, 300)}`,
    );
  }
  return files.map((f) => {
    if (f.startsWith("bundled:///")) return f;
    try {
      return realpathSync(f).split(path.sep).join("/");
    } catch {
      return f.split(path.sep).join("/");
    }
  });
}

function configuredLibs(pkg: WorkspacePackage): string[] {
  const config = readJson(path.join(pkg.dir, "tsconfig.json"), true);
  const libs =
    isRecord(config) && isRecord(config.compilerOptions) ? config.compilerOptions.lib : undefined;
  return Array.isArray(libs) ? libs.map(String) : [];
}

function at(root: string, file: string, f: Finding): Violation {
  return { file: `${relPath(root, file)}:${f.line}`, rule: f.rule, reason: f.reason };
}

/** B7: import specifiers. */
export function checkSpecifiers(
  specs: ReturnType<typeof importSpecifiers>,
  pkg: WorkspacePackage,
  packages: readonly WorkspacePackage[],
  config: BoundaryConfig,
): Finding[] {
  const out: Finding[] = [];
  const extra = new Set(config.extraImports[pkg.dirName] ?? []);
  for (const s of specs) {
    const v = s.value;
    if (v === "." || v === ".." || v.startsWith("./") || v.startsWith("../")) continue;
    if (v.startsWith("#")) {
      if (!v.startsWith("#src/"))
        out.push({ line: s.line, rule: "B7", reason: `import ${v} is not allowed` });
      continue;
    }
    if (isNodeBuiltin(v)) {
      out.push({
        line: s.line,
        rule: "B7",
        reason: `Node built-in ${v} is forbidden in plugin-safe code`,
      });
      continue;
    }
    if (v === "electron" || v.startsWith("electron/") || v.startsWith("@electron/")) {
      out.push({ line: s.line, rule: "B7", reason: `${v} is forbidden in plugin-safe code` });
      continue;
    }
    const name = packageNameOf(v);
    if (extra.has(name)) continue;
    if (name in pkg.deps.dependencies) {
      const ws = packages.find((p) => p.name === name);
      if (ws && !isMit(ws)) {
        out.push({
          line: s.line,
          rule: "B7",
          reason: `${name} is a workspace package that is not MIT`,
        });
      }
      continue;
    }
    if (name in pkg.deps.devDependencies) {
      out.push({ line: s.line, rule: "B7", reason: `${name} is listed only in devDependencies` });
    } else {
      out.push({ line: s.line, rule: "B7", reason: `${name} is not listed in dependencies` });
    }
  }
  return out;
}

/** Scans one MIT source file for B7, B8, B12 (declare of a value) and B14. */
export function scanMitSource(
  source: string,
  pkg: WorkspacePackage,
  packages: readonly WorkspacePackage[],
  config: BoundaryConfig,
): Finding[] {
  const { all, sig } = parse(source);
  return [
    ...checkSpecifiers(importSpecifiers(sig), pkg, packages, config),
    ...forbiddenGlobals(sig, B8_IDENTIFIERS, "B8"),
    ...constructorAccess(sig),
    ...nonLiteralDynamicImports(sig),
    ...declareValues(sig),
    ...tripleSlash(all),
  ];
}

export interface PlugSafeOptions {
  config?: BoundaryConfig;
  tsc?: string;
  /** Skip the `tsc --listFilesOnly` program audit, for unit tests of the other rules. */
  skipProgramAudit?: boolean;
}

export function checkPluginSafe(root: string, options: PlugSafeOptions = {}): Violation[] {
  const config = options.config ?? DEFAULT_CONFIG;
  const packages = loadWorkspace(root);
  const out: Violation[] = [];
  for (const pkg of packages.filter(isMit)) {
    const tsconfigViolations = checkTsconfig(root, pkg);
    out.push(...tsconfigViolations);
    if (!options.skipProgramAudit && exists(path.join(pkg.dir, "tsconfig.json"))) {
      const files = listProgramFiles(
        options.tsc ?? findTsc(root),
        path.join(pkg.dir, "tsconfig.json"),
      );
      out.push(...auditListedFiles(files, { root, pkg, packages, libs: configuredLibs(pkg) }));
    }
    for (const file of sourceFiles(path.join(pkg.dir, "src"))) {
      for (const f of scanMitSource(readFileSync(file, "utf8"), pkg, packages, config)) {
        out.push(at(root, file, f));
      }
    }
  }
  return out;
}
