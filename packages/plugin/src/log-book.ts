/**
 * The log: fixed codes with counts, times and flags. A line has no place for text, so no token, no
 * address, no path and no word of a note can be in it.
 */
import type { HostLog, LogCode, LogValue } from "@obsidockd/plugin-host";
import type { LocalStorageLike } from "./api.js";
import { LOG_KEY } from "./device-record.js";

export type PluginLogCode =
  | LogCode
  | "plugin-loaded"
  | "plugin-unloaded"
  | "guard-refused"
  | "guard-opened"
  | "other-sync-found"
  | "other-sync-accepted"
  | "paused"
  | "resumed"
  | "early-version-accepted"
  | "pairing-tried"
  | "pairing-refused"
  | "paired"
  | "unpaired"
  | "sync-stopped"
  | "storage-kept"
  | "network-failed"
  | "rules-changed"
  | "rules-not-kept";

export interface LogLine {
  readonly at: number;
  readonly code: PluginLogCode;
  readonly fields?: Readonly<Record<string, LogValue>>;
}

/** Lines kept. Local storage is small, and shared by every plugin. */
export const LOG_LINES = 400;
const SAVE_AFTER_MS = 2_000;

/** The same code again and again is one line with a count, for at most this long. */
const JOIN_MS = 60_000;

function line(raw: unknown): LogLine | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { at, code, fields } = raw as Partial<LogLine>;
  if (typeof at !== "number" || typeof code !== "string" || !/^[a-z-]{1,40}$/.test(code))
    return null;
  if (fields === undefined) return { at, code };
  const ok = Object.entries(fields).every(
    ([name, value]) =>
      /^[A-Za-z]{1,20}$/.test(name) && (typeof value === "number" || typeof value === "boolean"),
  );
  return ok ? { at, code, fields } : null;
}

export class LogBook implements HostLog {
  readonly #storage: LocalStorageLike;
  readonly #nowMs: () => number;
  readonly #later: (run: () => void, delayMs: number) => unknown;
  #lines: LogLine[];
  #waits = false;

  constructor(options: {
    readonly storage: LocalStorageLike;
    readonly nowMs: () => number;
    readonly later: (run: () => void, delayMs: number) => unknown;
  }) {
    this.#storage = options.storage;
    this.#nowMs = options.nowMs;
    this.#later = options.later;
    const kept = options.storage.loadLocalStorage(LOG_KEY);
    this.#lines = Array.isArray(kept) ? kept.flatMap((raw) => line(raw) ?? []) : [];
  }

  write(code: PluginLogCode, fields?: Readonly<Record<string, LogValue>>): void {
    const at = this.#nowMs();
    const last = this.#lines.at(-1);
    if (
      last !== undefined &&
      last.code === code &&
      fields === undefined &&
      at - last.at < JOIN_MS
    ) {
      const times = last.fields?.times;
      this.#lines[this.#lines.length - 1] = {
        at: last.at,
        code,
        fields: { times: (typeof times === "number" ? times : 1) + 1 },
      };
    } else {
      this.#lines.push({ at, code, ...(fields === undefined ? {} : { fields }) });
    }
    if (this.#lines.length > LOG_LINES) this.#lines = this.#lines.slice(-LOG_LINES);
    if (this.#waits) return;
    this.#waits = true;
    this.#later(() => this.save(), SAVE_AFTER_MS);
  }

  lines(): readonly LogLine[] {
    return this.#lines;
  }

  save(): void {
    this.#waits = false;
    try {
      this.#storage.saveLocalStorage(LOG_KEY, this.#lines);
    } catch {
      // A log that cannot be kept is no reason to stop.
    }
  }

  text(): string {
    return this.#lines
      .map(({ at, code, fields }) => {
        const rest = Object.entries(fields ?? {}).map(
          ([name, value]) => `${name}=${String(value)}`,
        );
        return [isoTime(at), code, ...rest].join(" ");
      })
      .join("\n");
  }
}

/** A time in UTC, without naming `Date`. */
export function isoTime(ms: number): string {
  const days = Math.floor(ms / 86_400_000);
  const rest = ms - days * 86_400_000;
  // Days to a date (the civil calendar, from March, so a leap day ends the year).
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1_460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0);
  const two = (n: number): string => String(n).padStart(2, "0");
  const clock = [rest / 3_600_000, (rest / 60_000) % 60, (rest / 1_000) % 60].map((n) =>
    two(Math.floor(n)),
  );
  return `${year}-${two(month)}-${two(day)}T${clock.join(":")}Z`;
}
