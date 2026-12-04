/**
 * Codes a person reads and types: groups of four, of 31 letters and digits none of which is easily
 * taken for another (no 0, 1, I, L or O). Each character carries 4.95 bits.
 */
import { randomInt } from "node:crypto";

export const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const GROUP = 4;
/** More than any code is long, with every space and dash a person may add. */
const MAX_TYPED = 100;

/** A new code of so many groups, with dashes between them. */
export function randomCode(groups: number): string {
  const parts: string[] = [];
  for (let g = 0; g < groups; g++) {
    let text = "";
    for (let i = 0; i < GROUP; i++) text += CODE_ALPHABET.charAt(randomInt(CODE_ALPHABET.length));
    parts.push(text);
  }
  return parts.join("-");
}

/** What was typed, without case, spaces and dashes. Null for what can be no code. */
export function typedCode(typed: unknown): string | null {
  if (typeof typed !== "string" || typed.length > MAX_TYPED) return null;
  const plain = typed.replaceAll(/[\s-]/g, "").toUpperCase();
  return plain === "" ? null : plain;
}
