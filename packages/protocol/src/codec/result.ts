/** The result of decoding one value. A failure names where and why, and never throws. */
export type Decoded<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

export function ok<T>(value: T): Decoded<T> {
  return { ok: true, value };
}

export function fail(reason: string): Decoded<never> {
  return { ok: false, reason };
}
