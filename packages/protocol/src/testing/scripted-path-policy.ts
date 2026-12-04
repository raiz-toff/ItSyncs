import type { CanonicalKey, VaultPath } from "../ids.js";
import type { PathPolicy } from "../ports/index.js";

export interface ScriptedPathPolicyOptions {
  /** Paths `check` rejects, compared by canonical key. */
  readonly rejected?: Iterable<string>;
  /** Folders outside the synced set, compared by canonical key. */
  readonly outsideSyncedSet?: Iterable<string>;
}

/** Lower-cases ASCII letters only, so a key never depends on the ICU library. */
function asciiLower(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    out += unit >= 65 && unit <= 90 ? String.fromCharCode(unit + 32) : text.charAt(i);
  }
  return out;
}

const ABSOLUTE = /^(?:[/\\]|[A-Za-z]:)/;

/** The `PathPolicy` double (table-h-interfaces section 1). */
export class ScriptedPathPolicy implements PathPolicy {
  readonly #rejected: ReadonlySet<string>;
  readonly #outside: readonly string[];

  constructor(options: ScriptedPathPolicyOptions = {}) {
    this.#rejected = new Set([...(options.rejected ?? [])].map(asciiLower));
    this.#outside = [...(options.outsideSyncedSet ?? [])].map(asciiLower);
  }

  check(path: VaultPath): { ok: true } | { ok: false; reason: string } {
    if (path === "") return { ok: false, reason: "empty-path" };
    if (path.includes("..") || ABSOLUTE.test(path)) return { ok: false, reason: "escapes-vault" };
    if (this.#rejected.has(asciiLower(path))) return { ok: false, reason: "scripted-rejection" };
    return { ok: true };
  }

  canonicalKey(path: VaultPath): CanonicalKey {
    return asciiLower(path) as CanonicalKey;
  }

  sameKey(a: VaultPath, b: VaultPath): boolean {
    return this.canonicalKey(a) === this.canonicalKey(b);
  }

  isAncestor(ancestor: VaultPath, descendant: VaultPath): boolean {
    return this.canonicalKey(descendant).startsWith(`${this.canonicalKey(ancestor)}/`);
  }

  inSyncedSet(path: VaultPath): boolean {
    if (!this.check(path).ok) return false;
    const key = this.canonicalKey(path);
    return !this.#outside.some((folder) => key === folder || key.startsWith(`${folder}/`));
  }
}
