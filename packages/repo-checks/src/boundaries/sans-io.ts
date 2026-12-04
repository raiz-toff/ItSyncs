import { readFileSync } from "node:fs";
import path from "node:path";
import { exists, relPath, toPosix } from "../fs-util.js";
import { CheckError, type Violation } from "../report.js";
import {
  B8_IDENTIFIERS,
  B10_GLOBALS,
  B10_MEMBERS,
  constructorAccess,
  declareGlobal,
  type Finding,
  forbiddenGlobals,
  forbiddenMembers,
  importSpecifiers,
  isNodeBuiltin,
  mathRandom,
  nonLiteralDynamicImports,
  numberParsing,
  parse,
  suppressionComments,
} from "../scanner/rules.js";
import {
  type BoundaryConfig,
  DEFAULT_CONFIG,
  isMit,
  loadWorkspace,
  sourceFiles,
  type WorkspacePackage,
} from "./packages.js";
import { checkSpecifiers } from "./plugin-safe.js";

interface Plan {
  nodeImports: boolean;
  determinism: boolean;
  numberParsing: boolean;
  suppressions: boolean;
}

function scanNodeImports(sig: ReturnType<typeof parse>["sig"]): Finding[] {
  return importSpecifiers(sig)
    .filter((s) => isNodeBuiltin(s.value))
    .map((s) => ({ line: s.line, rule: "B9", reason: `imports Node module ${s.value}` }));
}

/** Applies the sans-I/O and determinism rules that `plan` asks for. */
export function scanDeterminism(source: string, plan: Plan): Finding[] {
  const { all, sig } = parse(source);
  const out: Finding[] = [];
  if (plan.nodeImports) out.push(...scanNodeImports(sig));
  if (plan.determinism) {
    out.push(
      ...forbiddenGlobals(sig, B10_GLOBALS, "B10"),
      ...forbiddenMembers(sig, B10_MEMBERS, "B10"),
      ...mathRandom(sig),
    );
  }
  if (plan.numberParsing) out.push(...numberParsing(sig));
  if (plan.suppressions) out.push(...suppressionComments(all), ...declareGlobal(sig));
  return out;
}

export interface SansIoOptions {
  config?: BoundaryConfig;
}

function at(root: string, file: string, f: Finding): Violation {
  return { file: `${relPath(root, file)}:${f.line}`, rule: f.rule, reason: f.reason };
}

/** B9 to B12 on source, and B13 on the emitted JavaScript of MIT packages. */
export function checkSansIo(root: string, options: SansIoOptions = {}): Violation[] {
  const config = options.config ?? DEFAULT_CONFIG;
  const packages = loadWorkspace(root);
  const out: Violation[] = [];

  for (const pkg of packages) {
    const isCore = config.coreDirs.includes(pkg.dirName);
    const isKernel = pkg.dirName === config.kernelDir;
    if (!isCore && !isKernel) continue;
    const srcDir = path.join(pkg.dir, "src");
    for (const file of sourceFiles(srcDir)) {
      const relToSrc = toPosix(path.relative(srcDir, file));
      let plan: Plan;
      if (isCore) {
        plan = {
          nodeImports: true,
          determinism: true,
          numberParsing: `${pkg.dirName}/src/${relToSrc}` !== config.numberParsingFile,
          suppressions: true,
        };
      } else {
        plan = {
          nodeImports: !config.kernelNodeFiles.includes(relToSrc),
          determinism: !config.kernelGlobalFiles.includes(relToSrc),
          numberParsing: false,
          suppressions: false,
        };
      }
      for (const f of scanDeterminism(readFileSync(file, "utf8"), plan))
        out.push(at(root, file, f));
    }
  }

  for (const pkg of packages.filter(isMit)) out.push(...checkEmitted(root, pkg, packages, config));
  return out;
}

/** B13: the same scanner on `dist/src/**` of an MIT package. */
export function checkEmitted(
  root: string,
  pkg: WorkspacePackage,
  packages: readonly WorkspacePackage[],
  config: BoundaryConfig,
): Violation[] {
  const distSrc = path.join(pkg.dir, "dist", "src");
  if (!exists(distSrc)) {
    throw new CheckError(
      `${relPath(root, distSrc)} does not exist; build before running boundaries`,
    );
  }
  const isCore = config.coreDirs.includes(pkg.dirName);
  const out: Violation[] = [];
  for (const file of sourceFiles(distSrc, /\.(?:[cm]?js)$/)) {
    const source = readFileSync(file, "utf8");
    const { all, sig } = parse(source);
    const findings: Finding[] = [
      ...checkSpecifiers(importSpecifiers(sig), pkg, packages, config),
      ...forbiddenGlobals(sig, B8_IDENTIFIERS, "B8"),
      ...constructorAccess(sig),
      ...nonLiteralDynamicImports(sig),
    ];
    if (isCore) {
      findings.push(
        ...scanDeterminism(source, {
          nodeImports: false,
          determinism: true,
          numberParsing:
            `${pkg.dirName}/src/${toPosix(path.relative(distSrc, file)).replace(/\.js$/, ".ts")}` !==
            config.numberParsingFile,
          suppressions: true,
        }),
      );
    } else findings.push(...suppressionComments(all));
    for (const f of findings) {
      out.push({ ...at(root, file, f), reason: `${f.reason} (emitted JavaScript, B13)` });
    }
  }
  return out;
}
