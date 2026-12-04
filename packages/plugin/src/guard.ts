/**
 * The plugin is a prototype, so it runs in a test vault only. A test vault says so itself, with a
 * note in its top folder. Nothing else of a vault is read, and nothing is written, before that.
 */
import type { AdapterLike } from "./api.js";
import { TEST_VAULT_NOTES } from "./old-names.js";

export const GUARD_FILE = "ITSYNCS-TEST-VAULT.md";
export const GUARD_LINE = "I am a test vault";

/** The note's name, and for one version the name it had before the product's rename. */
export const GUARD_FILES: readonly string[] = [...new Set([GUARD_FILE, ...TEST_VAULT_NOTES])];

export function isGuardFile(path: string): boolean {
  return GUARD_FILES.includes(path);
}

export type GuardRefusal = "no-note" | "unreadable" | "first-line";
export type GuardAnswer =
  | { readonly ok: true }
  | { readonly ok: false; readonly why: GuardRefusal };

/** Reads the one note, and writes nothing. */
export async function checkTestVault(
  adapter: Pick<AdapterLike, "list" | "read">,
): Promise<GuardAnswer> {
  let text: string;
  try {
    // The listing gives the exact name, also on a disk that ignores case.
    const { files } = await adapter.list("/");
    const names = new Set(files.map((file) => file.replace(/^\//, "")));
    const note = GUARD_FILES.find((name) => names.has(name));
    if (note === undefined) return { ok: false, why: "no-note" };
    text = await adapter.read(note);
  } catch {
    return { ok: false, why: "unreadable" };
  }
  const first = (text.split("\n", 1)[0] ?? "").replace(/\r$/, "");
  return first === GUARD_LINE ? { ok: true } : { ok: false, why: "first-line" };
}

const WHY: Readonly<Record<GuardRefusal, string>> = {
  "no-note": `There is no note "${GUARD_FILE}" in the top folder.`,
  unreadable: `The note "${GUARD_FILE}" cannot be read.`,
  "first-line": `The first line of "${GUARD_FILE}" is not exactly "${GUARD_LINE}".`,
};

export function refusalText(why: GuardRefusal): string {
  return `This is not a test vault, so the prototype does nothing here. ${WHY[why]} Use it only in a vault made for testing, never with your real notes.`;
}

export class NotATestVault extends Error {
  override readonly name = "NotATestVault";
}

/** How long a good answer holds. A change of the vault asks again after it. */
export const GUARD_HOLDS_MS = 3_000;
/** A read asks this early, so a change that follows it is not held up between its check and itself. */
export const GUARD_RENEWS_MS = 1_000;

/** The guard in front of every read and every change of the vault. */
export class VaultGuard {
  readonly #adapter: Pick<AdapterLike, "list" | "read">;
  readonly #nowMs: () => number;
  readonly #refused: (why: GuardRefusal) => void;
  #goodAt = Number.NEGATIVE_INFINITY;
  #asked: Promise<GuardAnswer> | null = null;

  constructor(options: {
    readonly adapter: Pick<AdapterLike, "list" | "read">;
    readonly nowMs: () => number;
    /** The vault stopped saying that it is a test vault while the plugin ran. */
    readonly refused: (why: GuardRefusal) => void;
  }) {
    this.#adapter = options.adapter;
    this.#nowMs = options.nowMs;
    this.#refused = options.refused;
  }

  async check(): Promise<GuardAnswer> {
    this.#goodAt = Number.NEGATIVE_INFINITY;
    const answer = await checkTestVault(this.#adapter);
    if (answer.ok) this.#goodAt = this.#nowMs();
    return answer;
  }

  /** The note changed or went, so the last answer counts no more. */
  expire(): void {
    this.#goodAt = Number.NEGATIVE_INFINITY;
  }

  /** Null when the last good answer is newer than that. Otherwise asks, and throws on a refusal. */
  fresh(holdsMs = GUARD_HOLDS_MS): Promise<void> | null {
    return this.#nowMs() - this.#goodAt <= holdsMs ? null : this.#ask();
  }

  async #ask(): Promise<void> {
    this.#asked ??= this.check().finally(() => {
      this.#asked = null;
    });
    const answer = await this.#asked;
    if (answer.ok) return;
    this.#refused(answer.why);
    throw new NotATestVault("the vault does not say that it is a test vault");
  }
}

/** Why the gate in front of the vault is closed. */
export type GateRefusal = GuardRefusal | "no-consent";
export type GateAnswer = { readonly ok: true } | { readonly ok: false; readonly why: GateRefusal };

/**
 * What stands in front of every read and every change of the vault: the note of a test vault today,
 * and the person's own consent in a release build (specs/005-plugin-safety, part 5).
 */
export interface VaultGate {
  check(): Promise<GateAnswer>;
  expire(): void;
  /** Null when the vault may be used now. Otherwise asks, and throws on a refusal. */
  fresh(holdsMs?: number): Promise<void> | null;
}

export class NoConsent extends Error {
  override readonly name = "NoConsent";
}

/**
 * The gate of a release build: open once the person has read what an early version means and has
 * said that a backup exists. The answer is kept for the vault, so it is asked once.
 */
export class ConsentGate implements VaultGate {
  readonly #given: () => boolean;

  constructor(given: () => boolean) {
    this.#given = given;
  }

  async check(): Promise<GateAnswer> {
    return this.#given() ? { ok: true } : { ok: false, why: "no-consent" };
  }

  expire(): void {}

  fresh(): Promise<void> | null {
    if (this.#given()) return null;
    return Promise.reject(new NoConsent("the person has not agreed to sync this vault"));
  }
}
