/**
 * Two made-up languages to test layouts with, made from the English texts at run time:
 *
 * - `en-XA`: accented and about 40% longer, inside ⟦ ⟧. Text without the marks was not translated;
 *   two marked pieces side by side are a sentence glued from parts; a lost ⟧ is a text cut off.
 * - `ar-XB`: English written right to left. Each word is turned around with Unicode marks, and the
 *   page is laid out right to left, as for Arabic, Hebrew, Persian or Urdu.
 *
 * Only a text's own words change. Its values (file names, numbers) stay as they are, as they would
 * in a real translation.
 */
import { mapText, type Part } from "./message.js";

const ACCENTED: Readonly<Record<string, string>> = {
  a: "á",
  b: "ƀ",
  c: "ç",
  d: "ð",
  e: "é",
  f: "ƒ",
  g: "ĝ",
  h: "ĥ",
  i: "î",
  j: "ĵ",
  k: "ķ",
  l: "ļ",
  m: "ɱ",
  n: "ñ",
  o: "ö",
  p: "þ",
  q: "ǫ",
  r: "ŕ",
  s: "š",
  t: "ţ",
  u: "û",
  v: "ṽ",
  w: "ŵ",
  x: "ẋ",
  y: "ý",
  z: "ž",
  A: "Å",
  B: "Ɓ",
  C: "Ç",
  D: "Ð",
  E: "É",
  F: "Ƒ",
  G: "Ĝ",
  H: "Ĥ",
  I: "Î",
  J: "Ĵ",
  K: "Ķ",
  L: "Ļ",
  M: "Ṁ",
  N: "Ñ",
  O: "Ö",
  P: "Þ",
  Q: "Ǫ",
  R: "Ŕ",
  S: "Š",
  T: "Ţ",
  U: "Û",
  V: "Ṽ",
  W: "Ŵ",
  X: "Ẋ",
  Y: "Ý",
  Z: "Ž",
};

const OPEN = "⟦";
const CLOSE = "⟧";
const RLO = "\u202E";
const PDF = "\u202C";
const RLM = "\u200F";

/**
 * Accents every Latin letter, and makes each word of three letters or more half as long again: German
 * and Finnish texts are often 30 to 50% longer than English ones.
 */
function accent(text: string): string {
  return text.replace(/[A-Za-z]+/g, (word) => {
    const accented = [...word].map((c) => ACCENTED[c] ?? c).join("");
    if (word.length < 3) return accented;
    return accented + "~".repeat(Math.ceil(word.length / 2));
  });
}

/** Turns each Latin word around, so it reads right to left. */
function mirror(text: string): string {
  return text.replace(/[A-Za-z][A-Za-z'’]*/g, (word) => `${RLO}${word}${PDF}`);
}

export function pseudoParts(parts: readonly Part[], kind: "long" | "rtl"): Part[] {
  return mapText(parts, kind === "long" ? accent : mirror);
}

/** The marks around a whole text. */
export function pseudoFrame(text: string, kind: "long" | "rtl"): string {
  return kind === "long" ? `${OPEN}${text}${CLOSE}` : `${RLM}${text}`;
}

export const PSEUDO_MARKS = { open: OPEN, close: CLOSE } as const;
