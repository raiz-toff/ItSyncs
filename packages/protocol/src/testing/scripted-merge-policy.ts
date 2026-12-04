import type { VaultPath } from "../ids.js";
import type { MergeInput, MergePolicy, MergeResult, ValidationResult } from "../ports/index.js";
import { sha256ContentHash } from "../sha256.js";

/** A scripted merge may also throw, which the caller must count as a conflict (rule 4). */
export type ScriptedMergeResult =
  | MergeResult
  | { readonly kind: "throw"; readonly message: string };

export interface ScriptedMerge {
  readonly input: MergeInput;
  readonly result: ScriptedMergeResult;
}

export interface ScriptedValidation {
  readonly path: VaultPath;
  readonly content: Uint8Array;
  readonly result: ValidationResult;
}

export interface ScriptedMergePolicyOptions {
  readonly id?: string;
  readonly opaquePaths?: Iterable<VaultPath>;
  readonly merges?: readonly ScriptedMerge[];
  /**
   * Content not listed here is accepted. A scenario may reject content a scripted merge returns, to
   * model a validator that fails merge output (SP-067, SP-068). Such a script breaks rule 3 on
   * purpose, so a conformance run never uses one.
   */
  readonly validations?: readonly ScriptedValidation[];
}

function mergeKey(input: MergeInput): string {
  const hashes = [input.base, input.device, input.server].map(sha256ContentHash);
  return `${input.path}\n${hashes.join("\n")}`;
}

function validationKey(path: VaultPath, content: Uint8Array): string {
  return `${path}\n${sha256ContentHash(content)}`;
}

/** The `MergePolicy` double: results are scripted per path and content hashes. */
export class ScriptedMergePolicy implements MergePolicy {
  readonly id: string;
  readonly #opaque: ReadonlySet<string>;
  readonly #merges = new Map<string, ScriptedMergeResult>();
  readonly #validations = new Map<string, ValidationResult>();

  constructor(options: ScriptedMergePolicyOptions = {}) {
    this.id = options.id ?? "scripted-merge-policy";
    this.#opaque = new Set(options.opaquePaths ?? []);
    for (const { input, result } of options.merges ?? []) {
      const stored =
        result.kind === "merged"
          ? { kind: "merged" as const, content: Uint8Array.from(result.content) }
          : result;
      this.#merges.set(mergeKey(input), stored);
    }
    for (const { path, content, result } of options.validations ?? []) {
      this.#validations.set(validationKey(path, content), result);
    }
  }

  mergeability(path: VaultPath): "mergeable" | "opaque" {
    return this.#opaque.has(path) ? "opaque" : "mergeable";
  }

  merge(input: MergeInput): MergeResult {
    if (this.mergeability(input.path) === "opaque") {
      return { kind: "conflict", reason: "opaque-file-type" };
    }
    const scripted = this.#merges.get(mergeKey(input));
    if (scripted === undefined) return { kind: "conflict", reason: "no-scripted-merge" };
    if (scripted.kind === "throw") throw new Error(scripted.message);
    if (scripted.kind === "conflict") return scripted;
    return { kind: "merged", content: Uint8Array.from(scripted.content) };
  }

  validate(input: { path: VaultPath; content: Uint8Array }): ValidationResult {
    return this.#validations.get(validationKey(input.path, input.content)) ?? { kind: "accepted" };
  }
}
