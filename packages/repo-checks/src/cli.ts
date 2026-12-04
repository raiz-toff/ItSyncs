import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkBoundaries } from "./boundaries/index.js";
import { checkDco, ciRangeFromEnv } from "./dco.js";
import { checkLicences } from "./licences/index.js";
import {
  CheckError,
  EXIT_CANNOT_RUN,
  EXIT_PASS,
  EXIT_VIOLATION,
  type Output,
  report,
} from "./report.js";
import { checkSeedBudget } from "./seed-budget.js";
import { checkTrace, formatCounts } from "./trace.js";

const USAGE = `usage: cli.js <command> [options]

  boundaries                       licence direction, plugin-safe code, sans-I/O and determinism
  licences                         licences of third-party packages the plugin would import
  trace --junit <file>[,<file>] [--slow-junit <file>] [--require-all]
                                   every scenario has exactly one passing test
  dco --range <base>..<head>       every commit is signed off (or --ci to read the GitHub event)
  seed-budget --base <ref>         the seed budget was not lowered without approval (or --ci)

options for every command: --root <dir>   repository root (default: the current directory)
exit codes: 0 pass, 1 violation, 2 the check could not run`;

interface Args {
  command: string;
  flags: Map<string, string | true>;
}

const VALUE_FLAGS = new Set(["--root", "--junit", "--slow-junit", "--range", "--base"]);
const BOOLEAN_FLAGS = new Set(["--ci", "--require-all"]);

function parseArgs(argv: readonly string[]): Args {
  const [command, ...rest] = argv;
  if (!command) throw new CheckError("no command given");
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    if (BOOLEAN_FLAGS.has(a)) flags.set(a, true);
    else if (VALUE_FLAGS.has(a)) {
      const v = rest[++i];
      if (v === undefined) throw new CheckError(`${a} needs a value`);
      flags.set(a, v);
    } else throw new CheckError(`unknown option ${a}`);
  }
  return { command, flags };
}

function value(args: Args, flag: string): string | undefined {
  const v = args.flags.get(flag);
  return typeof v === "string" ? v : undefined;
}

export async function run(
  argv: readonly string[],
  io: Output,
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  try {
    const args = parseArgs(argv);
    const root = path.resolve(value(args, "--root") ?? process.cwd());
    switch (args.command) {
      case "boundaries":
        return report("boundaries", checkBoundaries(root), io);
      case "licences":
        return report("licences", await checkLicences(root), io);
      case "trace": {
        const junit = value(args, "--junit");
        if (!junit) throw new CheckError("trace needs --junit <file>");
        // Several suite reports, comma-separated, are read as one. The slow scenarios' report is
        // read when it exists, and must exist with --require-all.
        const slow = value(args, "--slow-junit");
        const result = checkTrace(root, {
          junit: junit.split(",").map((file) => path.resolve(file)),
          ...(slow === undefined ? {} : { slowJunit: path.resolve(slow) }),
          requireAll: args.flags.has("--require-all"),
        });
        io.out(formatCounts(result.counts));
        return report("trace", result.violations, io);
      }
      case "dco": {
        const range = value(args, "--range");
        if (range) return report("dco", checkDco(root, [range]), io);
        if (args.flags.has("--ci"))
          return report("dco", checkDco(root, ciRangeFromEnv(root, env).args), io);
        throw new CheckError("dco needs --range <base>..<head> or --ci");
      }
      case "seed-budget": {
        const base = value(args, "--base");
        if (base) return report("seed-budget", checkSeedBudget(root, base), io);
        if (args.flags.has("--ci")) {
          return report("seed-budget", checkSeedBudget(root, ciRangeFromEnv(root, env).base), io);
        }
        throw new CheckError("seed-budget needs --base <ref> or --ci");
      }
      default:
        throw new CheckError(`unknown command ${args.command}`);
    }
  } catch (e) {
    if (e instanceof CheckError) {
      io.err(`repo-checks: cannot run: ${e.message}`);
      if (/no command|unknown|needs/.test(e.message)) io.err(USAGE);
      return EXIT_CANNOT_RUN;
    }
    io.err(`repo-checks: unexpected error: ${(e as Error).stack ?? String(e)}`);
    return EXIT_CANNOT_RUN;
  }
}

const isMain = ((): boolean => {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  run(process.argv.slice(2), {
    out: (l) => process.stdout.write(`${l}\n`),
    err: (l) => process.stderr.write(`${l}\n`),
  }).then((code) => {
    process.exitCode = code;
  });
}

export { EXIT_CANNOT_RUN, EXIT_PASS, EXIT_VIOLATION };
