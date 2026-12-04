/**
 * The code that allows making the first admin (constitution, Principle IX): more than 64 bits, kept in
 * memory alone, in force for 30 minutes, and over as soon as there is an admin. A restart makes a new
 * one while there is none.
 */
import { randomInt, timingSafeEqual } from "node:crypto";
import { sha256Bytes } from "../runtime-ports.js";

export const SETUP_LIFETIME_MS = 30 * 60 * 1000;
/** No letter or digit that is easily taken for another: 31 of them, so 16 carry 79 bits. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const GROUPS = 4;
const GROUP = 4;

export class SetupCode {
  readonly #nowMs: () => number;
  readonly #code: string;
  readonly #hash: Buffer;
  readonly #untilMs: number;
  #over = false;

  constructor(nowMs: () => number) {
    this.#nowMs = nowMs;
    const groups: string[] = [];
    for (let g = 0; g < GROUPS; g++) {
      let text = "";
      for (let i = 0; i < GROUP; i++) text += ALPHABET.charAt(randomInt(ALPHABET.length));
      groups.push(text);
    }
    this.#code = groups.join("-");
    this.#hash = sha256Bytes(groups.join(""));
    this.#untilMs = nowMs() + SETUP_LIFETIME_MS;
  }

  /** The code, for the log and the command line, while it is in force. */
  shown(): string | null {
    return this.#over || this.#expired() ? null : this.#code;
  }

  check(typed: unknown): "ok" | "wrong" | "expired" {
    if (this.#over || this.#expired()) return "expired";
    if (typeof typed !== "string" || typed.length > 100) return "wrong";
    const hash = sha256Bytes(typed.replaceAll(/[\s-]/g, "").toUpperCase());
    return timingSafeEqual(hash, this.#hash) ? "ok" : "wrong";
  }

  /** There is an admin now. */
  end(): void {
    this.#over = true;
  }

  #expired(): boolean {
    return this.#nowMs() >= this.#untilMs;
  }
}
