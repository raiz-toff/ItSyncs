/**
 * The record of what happened, kept on this device when the app closes. It names files, so it stays
 * in local storage and is no part of the log or of the details for support.
 */
import { ACTIVITY_MAX, type ActivityEvent } from "@obsidockd/ui";
import type { LocalStorageLike } from "./api.js";
import { ACTIVITY_KEY } from "./device-record.js";

const SAVE_AFTER_MS = 1_000;

function event(raw: unknown): ActivityEvent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const e = raw as Partial<Record<keyof ActivityEvent, unknown>>;
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  if (typeof e.id !== "string" || typeof e.code !== "string" || typeof e.atMs !== "number") {
    return null;
  }
  return {
    id: e.id,
    atMs: e.atMs,
    code: e.code,
    path: text(e.path),
    file: text(e.file),
    reason: text(e.reason),
    otherPath: text(e.otherPath),
    count: typeof e.count === "number" ? e.count : 1,
  };
}

export class ActivityBook {
  readonly #storage: LocalStorageLike;
  readonly #nowMs: () => number;
  readonly #later: (run: () => void, delayMs: number) => unknown;
  /** Newest first. */
  #events: ActivityEvent[];
  #next: number;
  #waits = false;

  constructor(options: {
    readonly storage: LocalStorageLike;
    readonly nowMs: () => number;
    readonly later: (run: () => void, delayMs: number) => unknown;
  }) {
    this.#storage = options.storage;
    this.#nowMs = options.nowMs;
    this.#later = options.later;
    const kept = options.storage.loadLocalStorage(ACTIVITY_KEY);
    this.#events = Array.isArray(kept) ? kept.flatMap((raw) => event(raw) ?? []) : [];
    this.#next = this.#events.length;
  }

  events(): readonly ActivityEvent[] {
    return this.#events;
  }

  add(e: Pick<ActivityEvent, "code"> & Partial<ActivityEvent>): ActivityEvent {
    const atMs = this.#nowMs();
    const added: ActivityEvent = {
      path: null,
      file: null,
      reason: null,
      otherPath: null,
      count: 1,
      ...e,
      id: `${atMs}-${this.#next++}`,
      atMs,
    };
    this.#events = [added, ...this.#events].slice(0, ACTIVITY_MAX);
    if (!this.#waits) {
      this.#waits = true;
      this.#later(() => this.save(), SAVE_AFTER_MS);
    }
    return added;
  }

  save(): void {
    this.#waits = false;
    try {
      this.#storage.saveLocalStorage(ACTIVITY_KEY, this.#events);
    } catch {
      // The record is a help. Losing it loses nothing of the vault.
    }
  }
}
