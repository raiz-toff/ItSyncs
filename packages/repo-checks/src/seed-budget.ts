import { readFileSync } from "node:fs";
import path from "node:path";
import { git } from "./dco.js";
import { exists, isRecord } from "./fs-util.js";
import { CheckError, type Violation } from "./report.js";

export const SEED_BUDGET_FILE = "packages/sim-kernel/seed-budget.json";
export const ORCHESTRATION_LOG = "docs/ORCHESTRATION-LOG.md";
export const MINIMUM_FIRST_BUDGET = 1000;

function seedsOf(text: string, where: string): number | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(json)) return undefined;
  const s = json.seeds;
  void where;
  return typeof s === "number" && Number.isSafeInteger(s) && s > 0 ? s : undefined;
}

/**
 * S1 to S3. `base` is the base ref, or null when there is none to compare with.
 * The working tree is compared with the base, so an approval line can be checked before it is committed.
 */
export function checkSeedBudget(root: string, base: string | null): Violation[] {
  const file = path.join(root, SEED_BUDGET_FILE);
  const v = (rule: string, reason: string): Violation => ({ file: SEED_BUDGET_FILE, rule, reason });
  if (!exists(file)) return [v("S1", "seed-budget.json does not exist")];
  const seeds = seedsOf(readFileSync(file, "utf8"), SEED_BUDGET_FILE);
  if (seeds === undefined) return [v("S1", "seeds must be a positive integer")];

  let baseText: string | undefined;
  if (base !== null) {
    if (base.startsWith("-")) throw new CheckError(`base ref ${base} must not start with a dash`);
    if (!git(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`], true).ok) {
      throw new CheckError(`base ref ${base} cannot be resolved`);
    }
    const shown = git(root, ["show", `${base}:${SEED_BUDGET_FILE}`], true);
    if (shown.ok) baseText = shown.stdout;
  }

  if (baseText === undefined) {
    return seeds >= MINIMUM_FIRST_BUDGET
      ? []
      : [
          v(
            "S3",
            `no seed-budget.json at the base ref, so seeds must be at least ${MINIMUM_FIRST_BUDGET} (FR-113), found ${seeds}`,
          ),
        ];
  }
  const old = seedsOf(baseText, "base");
  if (old === undefined)
    throw new CheckError(`seed-budget.json at ${base} does not hold a positive integer seeds`);
  if (seeds >= old) return [];

  const diff = git(root, [
    "diff",
    "--unified=0",
    "--no-color",
    base as string,
    "--",
    ORCHESTRATION_LOG,
  ]).stdout;
  const wanted = new RegExp(
    `^\\+seed-budget: ${old} to ${seeds} approved by the owner on \\d{4}-\\d{2}-\\d{2}$`,
  );
  const found = diff.split("\n").some((l) => !l.startsWith("+++") && wanted.test(l));
  return found
    ? []
    : [
        v(
          "S2",
          `seeds fell from ${old} to ${seeds}; add the line "seed-budget: ${old} to ${seeds} approved by the owner on <date>" to ${ORCHESTRATION_LOG} in this change`,
        ),
      ];
}
