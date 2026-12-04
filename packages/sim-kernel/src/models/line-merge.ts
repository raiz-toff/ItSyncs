/**
 * The `MergePolicy` model used in random runs (simulation-kernel section 3, "Random workload").
 *
 * A deterministic three-way line merge (diff3) with an independent validator. Scenario tests keep
 * using `ScriptedMergePolicy`; this model answers any input, so a random run needs no script.
 */
import {
  type MergeInput,
  type MergePolicy,
  type MergeResult,
  utf8Encode,
  type ValidationResult,
  type VaultPath,
} from "@obsidockd/protocol";

/** Paths with these extensions are merged line by line. Every other path is opaque. */
export const LINE_MERGE_EXTENSIONS: readonly string[] = [".md", ".txt"];

/**
 * The largest product of line counts the merge will diff. Above it the merge answers `conflict`
 * rather than spend quadratic time, which keeps a random run's step cost bounded.
 */
export const LINE_MERGE_MAX_CELLS = 4_000_000;

/** A line that starts with one of these is a conflict marker, which merged content never holds. */
const CONFLICT_MARKERS: readonly string[] = ["<<<<<<<", ">>>>>>>", "|||||||"];

export interface LineMergeOptions {
  readonly id?: string;
  /** Lower-case extensions, each with its leading dot. */
  readonly extensions?: readonly string[];
  readonly maxCells?: number;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decode(bytes: Uint8Array): string | null {
  try {
    return UTF8.decode(bytes);
  } catch {
    return null;
  }
}

/** Splits text into lines that keep their `\n`, so joining them gives the text back exactly. */
export function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/**
 * For each line of `base`, the index of the line of `other` it is matched to by a longest common
 * subsequence, or -1. Ties are broken the same way every time, so the match is deterministic.
 */
function matchLines(base: readonly string[], other: readonly string[]): Int32Array {
  const rows = base.length;
  const cols = other.length;
  const width = cols + 1;
  // lengths[i * width + j] is the LCS length of base[i..] and other[j..].
  const lengths = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      lengths[i * width + j] =
        base[i] === other[j]
          ? (lengths[(i + 1) * width + j + 1] as number) + 1
          : Math.max(lengths[(i + 1) * width + j] as number, lengths[i * width + j + 1] as number);
    }
  }
  const match = new Int32Array(rows).fill(-1);
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (base[i] === other[j]) {
      match[i] = j;
      i++;
      j++;
    } else if ((lengths[(i + 1) * width + j] as number) >= (lengths[i * width + j + 1] as number)) {
      i++;
    } else {
      j++;
    }
  }
  return match;
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index]);
}

export type LineMergeOutcome =
  | { readonly kind: "merged"; readonly lines: readonly string[] }
  | { readonly kind: "conflict"; readonly reason: string };

/**
 * The diff3 merge of three line lists. Lines every side keeps are stable. Between stable lines, a
 * chunk changed on one side only takes that side, a chunk changed the same way on both sides takes
 * it once, and a chunk changed differently on both sides is a conflict.
 */
export function mergeLines(
  base: readonly string[],
  device: readonly string[],
  server: readonly string[],
): LineMergeOutcome {
  const toDevice = matchLines(base, device);
  const toServer = matchLines(base, server);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  let k = 0;
  for (;;) {
    if (i < base.length && toDevice[i] === j && toServer[i] === k) {
      out.push(base[i] as string);
      i++;
      j++;
      k++;
      continue;
    }
    // The next base line both sides kept ends the unstable chunk.
    let next = i;
    while (next < base.length && (toDevice[next] === -1 || toServer[next] === -1)) next++;
    const endJ = next < base.length ? (toDevice[next] as number) : device.length;
    const endK = next < base.length ? (toServer[next] as number) : server.length;
    const o = base.slice(i, next);
    const a = device.slice(j, endJ);
    const b = server.slice(k, endK);
    if (sameLines(a, o)) out.push(...b);
    else if (sameLines(b, o) || sameLines(a, b)) out.push(...a);
    else return { kind: "conflict", reason: "overlapping-edits" };
    i = next;
    j = endJ;
    k = endK;
    if (i >= base.length && j >= device.length && k >= server.length) break;
  }
  return { kind: "merged", lines: out };
}

/**
 * The validator, written apart from the merge so it checks the merge rather than trusting it.
 * Content on an opaque path is never merged, so any bytes there are accepted. Content on a
 * mergeable path must be UTF-8 text with no NUL and no conflict-marker line.
 */
export function validateLineContent(content: Uint8Array): ValidationResult {
  const text = decode(content);
  if (text === null) return { kind: "rejected", reason: "not-utf8" };
  if (text.includes("\u0000")) return { kind: "rejected", reason: "nul-byte" };
  for (const line of text.split("\n")) {
    if (CONFLICT_MARKERS.some((marker) => line.startsWith(marker))) {
      return { kind: "rejected", reason: "conflict-marker" };
    }
  }
  return { kind: "accepted" };
}

/** The line-merge model of `MergePolicy` (table-h-interfaces section 3). */
export class LineMergePolicy implements MergePolicy {
  readonly id: string;
  readonly #extensions: readonly string[];
  readonly #maxCells: number;

  constructor(options: LineMergeOptions = {}) {
    this.id = options.id ?? "line-merge-model";
    this.#extensions = [...(options.extensions ?? LINE_MERGE_EXTENSIONS)];
    this.#maxCells = options.maxCells ?? LINE_MERGE_MAX_CELLS;
  }

  mergeability(path: VaultPath): "mergeable" | "opaque" {
    const lower = path.toLowerCase();
    return this.#extensions.some((extension) => lower.endsWith(extension)) ? "mergeable" : "opaque";
  }

  merge(input: MergeInput): MergeResult {
    if (this.mergeability(input.path) === "opaque") {
      return { kind: "conflict", reason: "opaque-file-type" };
    }
    const texts = [input.base, input.device, input.server].map(decode);
    if (texts.some((text) => text === null)) return { kind: "conflict", reason: "not-utf8" };
    const [base, device, server] = (texts as string[]).map(splitLines) as [
      string[],
      string[],
      string[],
    ];
    const cells = base.length * Math.max(device.length, server.length);
    if (cells > this.#maxCells) return { kind: "conflict", reason: "too-large-to-merge" };
    const outcome = mergeLines(base, device, server);
    if (outcome.kind === "conflict") return outcome;
    const content = utf8Encode(outcome.lines.join(""));
    // Rule 3: content this policy returns must pass its own validator.
    if (validateLineContent(content).kind !== "accepted") {
      return { kind: "conflict", reason: "merged-content-invalid" };
    }
    return { kind: "merged", content };
  }

  validate(input: { path: VaultPath; content: Uint8Array }): ValidationResult {
    if (this.mergeability(input.path) === "opaque") return { kind: "accepted" };
    return validateLineContent(input.content);
  }
}
