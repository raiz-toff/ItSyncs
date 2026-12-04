/**
 * Text helpers that need no platform API. `TextEncoder` is a DOM or Node global, so the protocol
 * carries its own UTF-8 encoder.
 */

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/** True when the string has no unpaired UTF-16 surrogate, so it has exactly one UTF-8 form. */
export function isWellFormedString(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (isHighSurrogate(unit)) {
      if (!isLowSurrogate(text.charCodeAt(i + 1))) return false;
      i++;
    } else if (isLowSurrogate(unit)) {
      return false;
    }
  }
  return true;
}

/**
 * Encodes a well-formed string as UTF-8. An unpaired surrogate throws a `RangeError` instead of
 * becoming U+FFFD, because two different strings must never share one encoding.
 */
export function utf8Encode(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let point = text.charCodeAt(i);
    if (isHighSurrogate(point)) {
      const low = text.charCodeAt(i + 1);
      if (!isLowSurrogate(low)) throw new RangeError("string holds an unpaired surrogate");
      point = 0x10000 + ((point - 0xd800) << 10) + (low - 0xdc00);
      i++;
    } else if (isLowSurrogate(point)) {
      throw new RangeError("string holds an unpaired surrogate");
    }
    if (point < 0x80) {
      out.push(point);
    } else if (point < 0x800) {
      out.push(0xc0 | (point >> 6), 0x80 | (point & 0x3f));
    } else if (point < 0x10000) {
      out.push(0xe0 | (point >> 12), 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f));
    } else {
      out.push(
        0xf0 | (point >> 18),
        0x80 | ((point >> 12) & 0x3f),
        0x80 | ((point >> 6) & 0x3f),
        0x80 | (point & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}
