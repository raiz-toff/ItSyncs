/** One rule violation, reported as `file: rule: reason`. */
export interface Violation {
  file: string;
  rule?: string;
  reason: string;
}

/** Thrown when a check could not run at all. The CLI maps it to exit code 2. */
export class CheckError extends Error {}

export const EXIT_PASS = 0;
export const EXIT_VIOLATION = 1;
export const EXIT_CANNOT_RUN = 2;

export interface Output {
  out(line: string): void;
  err(line: string): void;
}

export function formatViolation(v: Violation): string {
  return `${v.file}: ${v.rule ? `${v.rule}: ` : ""}${v.reason}`;
}

/** Prints every violation, one per line, and returns the exit code. */
export function report(name: string, violations: readonly Violation[], io: Output): number {
  if (violations.length === 0) {
    io.out(`${name}: ok`);
    return EXIT_PASS;
  }
  for (const v of violations) io.err(formatViolation(v));
  io.err(`${name}: ${violations.length} violation${violations.length === 1 ? "" : "s"}`);
  return EXIT_VIOLATION;
}
