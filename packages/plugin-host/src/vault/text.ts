/** Strict UTF-8, because a note is changed as text only when its bytes and its text are the same. */
import { utf8Encode } from "@obsidockd/protocol";

const CHUNK = 8_192;

/** The text these bytes encode, or null when they are not exactly valid UTF-8. */
function decode(bytes: Uint8Array): string | null {
  const parts: string[] = [];
  let units: number[] = [];
  for (let i = 0; i < bytes.length; ) {
    const lead = bytes[i] as number;
    let point = lead;
    let length = 1;
    if (lead >= 0x80) {
      if (lead >= 0xc2 && lead <= 0xdf) length = 2;
      else if (lead >= 0xe0 && lead <= 0xef) length = 3;
      else if (lead >= 0xf0 && lead <= 0xf4) length = 4;
      else return null;
      point = lead & (length === 2 ? 0x1f : length === 3 ? 0x0f : 0x07);
      for (let k = 1; k < length; k++) {
        const next = bytes[i + k];
        if (next === undefined || (next & 0xc0) !== 0x80) return null;
        point = (point << 6) | (next & 0x3f);
      }
      if (length === 3 && (point < 0x800 || (point >= 0xd800 && point <= 0xdfff))) return null;
      if (length === 4 && (point < 0x10000 || point > 0x10ffff)) return null;
    }
    i += length;
    if (point < 0x10000) units.push(point);
    else units.push(0xd800 + ((point - 0x10000) >> 10), 0xdc00 + ((point - 0x10000) & 0x3ff));
    if (units.length >= CHUNK) {
      parts.push(String.fromCharCode(...units));
      units = [];
    }
  }
  parts.push(String.fromCharCode(...units));
  return parts.join("");
}

/**
 * The text of a file that can be changed as text. Null for bytes that are not valid UTF-8, and for
 * a leading byte order mark, which a text API may strip, so the text would not be the bytes.
 */
export function textOf(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return null;
  return decode(bytes);
}

/** The bytes of a text an editor holds, or null when it has no UTF-8 form. */
export function bytesOf(text: string): Uint8Array | null {
  try {
    return utf8Encode(text);
  } catch {
    return null;
  }
}
