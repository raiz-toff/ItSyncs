import { readFileSync } from "node:fs";
import path from "node:path";
import { relPath, toPosix } from "../fs-util.js";
import type { Violation } from "../report.js";
import { importSpecifiers, parse } from "../scanner/rules.js";
import {
  type BoundaryConfig,
  DEFAULT_CONFIG,
  DEP_FIELDS,
  isAgpl,
  isMit,
  loadWorkspace,
  sourceFiles,
  type WorkspacePackage,
} from "./packages.js";

/** B1: every workspace package declares MIT or AGPL-3.0-only. */
function b1(packages: readonly WorkspacePackage[], root: string): Violation[] {
  const out: Violation[] = [];
  for (const p of packages) {
    if (p.license !== "MIT" && p.license !== "AGPL-3.0-only") {
      out.push({
        file: `${p.relDir}/package.json`,
        rule: "B1",
        reason: `license must be exactly MIT or AGPL-3.0-only, found ${JSON.stringify(p.license)}`,
      });
    }
  }
  void root;
  return out;
}

/** B2: an MIT package reaches no AGPL package through any dependency field. */
function b2(packages: readonly WorkspacePackage[]): Violation[] {
  const byName = new Map(packages.map((p) => [p.name, p]));
  const out: Violation[] = [];
  for (const start of packages.filter(isMit)) {
    const seen = new Set<string>([start.name]);
    const queue: { pkg: WorkspacePackage; chain: string[] }[] = [
      { pkg: start, chain: [start.name] },
    ];
    while (queue.length > 0) {
      const { pkg, chain } = queue.shift() as { pkg: WorkspacePackage; chain: string[] };
      for (const field of DEP_FIELDS) {
        for (const dep of Object.keys(pkg.deps[field])) {
          const target = byName.get(dep);
          if (!target || seen.has(dep)) continue;
          seen.add(dep);
          const next = [...chain, dep];
          if (isAgpl(target)) {
            out.push({
              file: `${start.relDir}/package.json`,
              rule: "B2",
              reason: `MIT package depends on AGPL package ${dep} (${next.join(" -> ")}, in ${field})`,
            });
          } else queue.push({ pkg: target, chain: next });
        }
      }
    }
  }
  return out;
}

function isRelative(spec: string): boolean {
  return spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../");
}

/** B3: no source file imports across package directories by relative path. */
function b3(packages: readonly WorkspacePackage[], root: string): Violation[] {
  const out: Violation[] = [];
  for (const p of packages) {
    for (const file of sourceFiles(p.dir)) {
      const { sig } = parse(readFileSync(file, "utf8"));
      for (const spec of importSpecifiers(sig)) {
        if (!isRelative(spec.value)) continue;
        const target = path.resolve(path.dirname(file), spec.value);
        const rel = path.relative(p.dir, target);
        if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          out.push({
            file: `${relPath(root, file)}:${spec.line}`,
            rule: "B3",
            reason: `relative import ${spec.value} leaves the package directory`,
          });
        }
      }
    }
  }
  return out;
}

/** B4: production source of the core and server packages never imports a /testing entry point. */
function b4(
  packages: readonly WorkspacePackage[],
  root: string,
  config: BoundaryConfig,
): Violation[] {
  const out: Violation[] = [];
  const production = [...config.coreDirs, ...config.serverDirs];
  for (const p of packages.filter((x) => production.includes(x.dirName))) {
    const srcDir = path.join(p.dir, "src");
    const own = path.join(srcDir, "testing") + path.sep;
    for (const file of sourceFiles(srcDir)) {
      if (file.startsWith(own)) continue;
      const { sig } = parse(readFileSync(file, "utf8"));
      for (const spec of importSpecifiers(sig)) {
        if (spec.value.split("/").includes("testing")) {
          out.push({
            file: `${relPath(root, file)}:${spec.line}`,
            rule: "B4",
            reason: `production source imports the testing entry point ${spec.value}`,
          });
        }
      }
    }
  }
  return out;
}

export function checkLicenceDirection(
  root: string,
  config: BoundaryConfig = DEFAULT_CONFIG,
): Violation[] {
  const packages = loadWorkspace(root);
  return [
    ...b1(packages, root),
    ...b2(packages),
    ...b3(packages, root),
    ...b4(packages, root, config),
  ].map((v) => ({ ...v, file: toPosix(v.file) }));
}
