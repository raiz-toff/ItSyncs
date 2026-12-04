/**
 * Things in a name that a person may not have meant (specs/004-path-rules, rule 8). None of them
 * stops a sync and none is changed by the rules: they are told, and the person decides.
 */
import { codePoints, isIgnorable, isMark, textOf, toNfc } from "./unicode.js";

export type NameNoteKind =
  /** A character that shows nothing, like a zero-width space. */
  | "invisible-character"
  /** A mark that turns the direction of the text, which can show a name in another order. */
  | "direction-mark"
  /** A space that is not the usual one, like a no-break space. */
  | "unusual-space"
  /** A space at the start of the name. */
  | "leading-space"
  /** A character that breaks an Obsidian link to the note: `# ^ [ ] |`. */
  | "breaks-links"
  /** The name is spelled with letters and their accents apart, as macOS gives it. */
  | "accents-apart";

export interface NameNote {
  readonly kind: NameNoteKind;
  /** Where in the name, counted in UTF-16 units. */
  readonly at: number;
  /** The code point as Unicode writes it, like `U+200B`. */
  readonly codePoint: string;
}

const DIRECTION = [0x61c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e];
const SPACES = [0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f];
const LINK_BREAKERS = "#^[]|";
/** Joiners and variation selectors have a use after a letter or an emoji. */
const HAS_A_USE = [0x200c, 0x200d];

function isDirection(point: number): boolean {
  return DIRECTION.includes(point) || (point >= 0x2066 && point <= 0x2069);
}

function isUnusualSpace(point: number): boolean {
  return SPACES.includes(point) || (point >= 0x2000 && point <= 0x200a);
}

function isSelector(point: number): boolean {
  return (
    (point >= 0xfe00 && point <= 0xfe0f) ||
    (point >= 0xe0100 && point <= 0xe01ef) ||
    (point >= 0xe0020 && point <= 0xe007f) ||
    (point >= 0x180b && point <= 0x180f)
  );
}

const name16 = (point: number): string => `U+${point.toString(16).toUpperCase().padStart(4, "0")}`;

/** What a person may want to know about one name. Empty for nearly every name. */
export function nameNotes(name: string): NameNote[] {
  const out: NameNote[] = [];
  const points = codePoints(name);
  let at = 0;
  for (let i = 0; i < points.length; i++) {
    const point = points[i] as number;
    const before = i === 0 ? null : (points[i - 1] as number);
    const note = (kind: NameNoteKind): void => {
      out.push({ kind, at, codePoint: name16(point) });
    };
    if (isDirection(point)) note("direction-mark");
    else if (isUnusualSpace(point)) note("unusual-space");
    else if (point === 0x20 && i === 0) note("leading-space");
    else if (point < 0x80 && LINK_BREAKERS.includes(String.fromCharCode(point)))
      note("breaks-links");
    else if (isIgnorable(point)) {
      // After a letter of a script that joins, after a mark, or after an emoji, these do their work.
      const used =
        before !== null &&
        before > 0x7f &&
        !isIgnorable(before) &&
        (HAS_A_USE.includes(point) || isSelector(point));
      const usedAfterMark = before !== null && isMark(before) && HAS_A_USE.includes(point);
      if (!used && !usedAfterMark) note("invisible-character");
    }
    at += point < 0x10000 ? 1 : 2;
  }
  if (toNfc(name) !== name) {
    out.push({ kind: "accents-apart", at: 0, codePoint: name16(points[0] ?? 0) });
  }
  return out;
}

/** The name without what `nameNotes` calls invisible or a direction mark, to offer to the person. */
export function withoutInvisible(name: string): string {
  const drop = new Set<number>();
  for (const note of nameNotes(name)) {
    if (note.kind === "invisible-character" || note.kind === "direction-mark") drop.add(note.at);
  }
  const out: number[] = [];
  let at = 0;
  for (const point of codePoints(name)) {
    if (!drop.has(at)) out.push(point);
    at += point < 0x10000 ? 1 : 2;
  }
  return textOf(out);
}
