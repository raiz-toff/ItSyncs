/** Versions as three numbers, such as 0.1.0. Anything else is no version, and is never compared. */
const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

function parts(text: string | null): readonly number[] | null {
  const found = text === null ? null : VERSION.exec(text);
  return found === null ? null : [Number(found[1]), Number(found[2]), Number(found[3])];
}

/** True: both are versions, and `version` is the older one. */
export function olderThan(version: string | null, other: string | null): boolean {
  const [a, b] = [parts(version), parts(other)];
  if (a === null || b === null) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}
