/**
 * The admin's recovery codes: ten of them, each of 20 characters (99 bits), each good once. Only the
 * SHA-256 of a code is kept. A code is random and long, so a slow hash would protect nothing more.
 *
 * A typed code is compared with every code that is left, each in constant time, so the answer takes
 * as long whichever it was, or none.
 */
import { timingSafeEqual } from "node:crypto";
import type { AdminRecords } from "@obsidockd/server-store";
import { sha256Bytes } from "../runtime-ports.js";
import { randomCode, typedCode } from "./code-text.js";

export const RECOVERY_CODES = 10;
const GROUPS = 5;
/** The owner is told to make new ones from here on. */
export const FEW_CODES = 3;

const hashOf = (plain: string): Buffer => sha256Bytes(plain);

export class RecoveryCodes {
  readonly #records: AdminRecords;
  readonly #nowMs: () => number;

  constructor(records: AdminRecords, nowMs: () => number) {
    this.#records = records;
    this.#nowMs = nowMs;
  }

  /** A new set in place of every code there was. This is the only time the codes are known. */
  make(): readonly string[] {
    const codes = new Set<string>();
    while (codes.size < RECOVERY_CODES) codes.add(randomCode(GROUPS));
    const hashes = [...codes].map((code) => hashOf(code.replaceAll("-", "")));
    this.#records.replaceRecoveryCodes(hashes, this.#nowMs());
    return [...codes];
  }

  /** The record of the code that was typed, when it is one that still works. It is not used up. */
  find(typed: unknown): number | null {
    const plain = typedCode(typed);
    // Hashed in any case, so that what can be no code takes as long as one that is none.
    const hash = hashOf(plain ?? "");
    let found: number | null = null;
    for (const code of this.#records.recoveryCodes()) {
      if (timingSafeEqual(hash, code.hash) && plain !== null) found = code.id;
    }
    return found;
  }

  left(): number {
    return this.#records.recoveryCodesLeft();
  }

  /** Whether the owner typed one of the set back. */
  saved(): boolean {
    return this.#records.recoveryCodesSaved();
  }

  markSaved(): void {
    this.#records.markRecoveryCodesSaved(this.#nowMs());
  }
}
