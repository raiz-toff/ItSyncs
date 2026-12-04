import { readdirSync } from "node:fs";
import path from "node:path";
import { exists, isRecord, readJson, relPath, toPosix, walk } from "../fs-util.js";
import { CheckError } from "../report.js";

export const DEP_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

export interface WorkspacePackage {
  /** Directory name below its workspace folder, such as `protocol`. */
  dirName: string;
  /** Absolute directory. */
  dir: string;
  /** Directory relative to the repository root, in POSIX form. */
  relDir: string;
  name: string;
  license: unknown;
  deps: Record<(typeof DEP_FIELDS)[number], Record<string, string>>;
}

export interface BoundaryConfig {
  /** Packages whose source is sans-I/O core code, by directory name. */
  coreDirs: string[];
  /** Packages that run on a server: not core code, but B4 holds for their source too. */
  serverDirs: string[];
  /** The simulation kernel directory name. */
  kernelDir: string;
  /** Kernel files, relative to its `src`, that may import `node:` modules. */
  kernelNodeFiles: string[];
  /** Kernel files, relative to its `src`, that may name forbidden globals. */
  kernelGlobalFiles: string[];
  /** The one core file where `Number(`, `parseInt(` and `parseFloat(` are allowed. */
  numberParsingFile: string;
  /** Extra import specifiers an MIT package may use, by directory name. */
  extraImports: Record<string, string[]>;
}

export const DEFAULT_CONFIG: BoundaryConfig = {
  coreDirs: ["protocol", "device-core", "server-core"],
  serverDirs: ["server-store", "server-app"],
  kernelDir: "sim-kernel",
  kernelNodeFiles: ["cli.ts", "worker.ts"],
  kernelGlobalFiles: ["ambient-guard.ts"],
  numberParsingFile: "protocol/src/codec/numbers.ts",
  extraImports: { "obsidian-plugin-client": ["obsidian"] },
};

function depMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (isRecord(v)) for (const [k, val] of Object.entries(v)) out[k] = String(val);
  return out;
}

/** Reads the workspace packages named by the root `package.json`. */
export function loadWorkspace(root: string): WorkspacePackage[] {
  const rootManifest = readJson(path.join(root, "package.json"));
  if (!isRecord(rootManifest) || !Array.isArray(rootManifest.workspaces)) {
    throw new CheckError("package.json has no workspaces array");
  }
  const dirs: string[] = [];
  for (const pattern of rootManifest.workspaces as unknown[]) {
    const p = String(pattern);
    if (p.endsWith("/*")) {
      const base = path.join(root, p.slice(0, -2));
      if (!exists(base)) continue;
      for (const e of readdirSync(base, { withFileTypes: true })) {
        if (e.isDirectory() && exists(path.join(base, e.name, "package.json"))) {
          dirs.push(path.join(base, e.name));
        }
      }
    } else if (exists(path.join(root, p, "package.json"))) {
      dirs.push(path.join(root, p));
    }
  }
  dirs.sort();
  return dirs.map((dir) => {
    const m = readJson(path.join(dir, "package.json"));
    if (!isRecord(m)) throw new CheckError(`${relPath(root, dir)}/package.json is not an object`);
    return {
      dirName: path.basename(dir),
      dir,
      relDir: relPath(root, dir),
      name: typeof m.name === "string" ? m.name : path.basename(dir),
      license: m.license,
      deps: {
        dependencies: depMap(m.dependencies),
        devDependencies: depMap(m.devDependencies),
        peerDependencies: depMap(m.peerDependencies),
        optionalDependencies: depMap(m.optionalDependencies),
      },
    };
  });
}

export const isMit = (p: WorkspacePackage): boolean => p.license === "MIT";
export const isAgpl = (p: WorkspacePackage): boolean =>
  typeof p.license === "string" && /AGPL/i.test(p.license);

const SOURCE_FILE = /\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/;

/** Source files of a package below one of its folders, without declaration files. */
export function sourceFiles(dir: string, ext: RegExp = SOURCE_FILE): string[] {
  return walk(dir, {
    skipDirs: ["node_modules", "dist", "fixtures", ".git"],
    match: (n) => ext.test(n),
  });
}

export { relPath, toPosix };
