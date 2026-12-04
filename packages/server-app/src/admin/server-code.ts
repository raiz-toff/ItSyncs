/**
 * The code for an owner who lost every other way in. Only a command on the server's own machine makes
 * one, through the control socket. It has 79 bits, is kept in memory alone, works for 15 minutes and
 * once. A new one ends the one before, and so does a restart.
 */
import { timingSafeEqual } from "node:crypto";
import { sha256Bytes } from "../runtime-ports.js";
import { randomCode, typedCode } from "./code-text.js";

export const SERVER_CODE_LIFETIME_MS = 15 * 60 * 1000;
const GROUPS = 4;

export interface MadeServerCode {
  readonly code: string;
  readonly untilMs: number;
}

export class ServerCode {
  readonly #nowMs: () => number;
  #hash: Buffer | null = null;
  #untilMs = 0;

  constructor(nowMs: () => number) {
    this.#nowMs = nowMs;
  }

  make(): MadeServerCode {
    const code = randomCode(GROUPS);
    this.#hash = sha256Bytes(code.replaceAll("-", ""));
    this.#untilMs = this.#nowMs() + SERVER_CODE_LIFETIME_MS;
    return { code, untilMs: this.#untilMs };
  }

  /** `none`: no code is in force, so nothing typed can be right. */
  check(typed: unknown): "ok" | "wrong" | "none" {
    if (this.#hash !== null && this.#nowMs() >= this.#untilMs) this.#hash = null;
    const plain = typedCode(typed);
    const hash = sha256Bytes(plain ?? "");
    if (this.#hash === null) return "none";
    return timingSafeEqual(hash, this.#hash) && plain !== null ? "ok" : "wrong";
  }

  /** It was used. */
  end(): void {
    this.#hash = null;
  }
}
