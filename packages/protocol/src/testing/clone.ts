/** Deep copies of plain data, so a double never shares memory with its caller. */
export function cloneData<T>(value: T): T {
  if (value instanceof Uint8Array) return Uint8Array.from(value) as T;
  if (Array.isArray(value)) return value.map((item) => cloneData(item)) as T;
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = cloneData(item);
    return out as T;
  }
  return value;
}
