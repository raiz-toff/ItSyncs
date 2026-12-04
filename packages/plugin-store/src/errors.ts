/**
 * Why a store call failed. The port has no failure result, so every one of these reaches the driver
 * as a thrown error, and the driver restarts the machine (plugin architecture, section 1.1 rule 3).
 *
 * - `full`: the browser refused the space. Nothing of the call was kept.
 * - `aborted`: the transaction was aborted. Nothing of the call was kept.
 * - `closed`: the connection to the database is gone, or the store was closed.
 * - `fenced`: another copy of the plugin took this store over. Nothing of the call was kept.
 * - `damaged`: the store's records contradict each other. The next `load` answers `lost`.
 * - `newer-version`: a newer plugin wrote this store. It was not changed.
 * - `blocked`: a connection of another copy keeps the database from being opened.
 * - `failed`: any other storage error.
 */
export type StoreFailure =
  | "full"
  | "aborted"
  | "closed"
  | "fenced"
  | "damaged"
  | "newer-version"
  | "blocked"
  | "failed";

export class PluginStoreError extends Error {
  readonly failure: StoreFailure;

  constructor(failure: StoreFailure, message: string) {
    super(message);
    this.name = "PluginStoreError";
    this.failure = failure;
  }
}

/** Records that contradict each other. Inside this package only: it becomes `lost` or `damaged`. */
export class Damage extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "Damage";
  }
}

/** The damaged generation must be set aside before this transaction can make a new store. */
export class MustReplace extends Damage {}

function textOf(error: unknown, field: "name" | "message"): string {
  if (typeof error !== "object" || error === null) return "";
  const value = (error as Record<string, unknown>)[field];
  return typeof value === "string" ? value : "";
}

const FAILURES: ReadonlyMap<string, StoreFailure> = new Map([
  ["QuotaExceededError", "full"],
  ["AbortError", "aborted"],
  ["InvalidStateError", "closed"],
  ["VersionError", "newer-version"],
]);

/** Keeps this package's own errors, and names a browser's by what a caller can do about them. */
export function storeError(error: unknown): Error {
  if (error instanceof PluginStoreError || error instanceof Damage) return error;
  if (error instanceof RangeError || error instanceof TypeError) return error;
  const name = textOf(error, "name");
  const message = textOf(error, "message");
  return new PluginStoreError(
    FAILURES.get(name) ?? "failed",
    `${name === "" ? "unknown error" : name}: ${message}`,
  );
}
