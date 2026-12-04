/**
 * Numbers, sizes, percents, dates, "5 minutes ago" and lists, in a language's own way, with what the
 * runtime already has (`Intl`): no data of our own, nothing to download. When the runtime does not
 * know a language, or lacks one of these parts (an old phone), the English form is written.
 *
 * Times take the same `Clock` as the rest of the interface, so a tree is the same every time it is
 * built from the same facts.
 */
import type { Clock } from "../format.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface Formats {
  readonly locale: string;
  /** 1,234 · 1.234 · १,२३४ · ١٬٢٣٤ */
  number(n: number): string;
  /** A share from 0 to 100: 45% · 45 % · ٤٥٪ */
  percent(p: number): string;
  /** 512 bytes · 2.5 MB · 2,5 MB · २.५ GB. Steps of 1,000, as file managers on phones and Macs. */
  size(bytes: number): string;
  /** The date alone, in the person's time: 5 Mar 2026 · 05.03.2026 */
  date(ms: number, clock: Clock): string;
  /** Date and time: 5 Mar 2026, 14:02 */
  dateTime(ms: number, clock: Clock): string;
  /** now · 5 minutes ago · yesterday · 3 days ago; older than 30 days: the date and time. */
  ago(ms: number, clock: Clock): string;
  /** The heading of a day: Today · Yesterday · 5 Mar 2026. */
  day(ms: number, clock: Clock): string;
  /** a, b and c · a, b oder c · a, b र c */
  list(items: readonly string[], kind?: "and" | "or"): string;
}

function attempt<T>(make: () => T): T | null {
  try {
    return make();
  } catch {
    return null;
  }
}

const ENGLISH_MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const two = (n: number): string => String(n).padStart(2, "0");

/** The person's local time, read as UTC, so the formats need no time zone database. */
function local(ms: number, clock: Clock): Date {
  return new Date(ms + clock.offsetMinutes * MINUTE);
}

function daysAgo(ms: number, clock: Clock): number {
  const offset = clock.offsetMinutes * MINUTE;
  return Math.floor((clock.nowMs + offset) / DAY) - Math.floor((ms + offset) / DAY);
}

function upperFirst(text: string, locale: string): string {
  const first = text.codePointAt(0);
  if (first === undefined) return text;
  const char = String.fromCodePoint(first);
  return (attempt(() => char.toLocaleUpperCase(locale)) ?? char) + text.slice(char.length);
}

const CACHE = new Map<string, Formats>();

/** The formats of one language. Made once for each tag. */
export function formatsFor(locale: string): Formats {
  let formats = CACHE.get(locale);
  if (formats === undefined) {
    formats = makeFormats(locale);
    CACHE.set(locale, formats);
  }
  return formats;
}

function makeFormats(locale: string): Formats {
  const numbers = attempt(() => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }));
  const percents = attempt(() => new Intl.NumberFormat(locale, { style: "percent" }));
  const unit = (name: string, display: "short" | "long"): Intl.NumberFormat | null =>
    attempt(
      () =>
        new Intl.NumberFormat(locale, {
          style: "unit",
          unit: name,
          unitDisplay: display,
          maximumFractionDigits: 1,
        }),
    );
  const units = {
    byte: unit("byte", "long"),
    kilobyte: unit("kilobyte", "short"),
    megabyte: unit("megabyte", "short"),
    gigabyte: unit("gigabyte", "short"),
    terabyte: unit("terabyte", "short"),
  };
  const dates = attempt(
    () => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }),
  );
  const dateTimes = attempt(
    () =>
      new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }),
  );
  const relative = attempt(() => new Intl.RelativeTimeFormat(locale, { numeric: "auto" }));
  const lists = {
    and: attempt(() => new Intl.ListFormat(locale, { type: "conjunction" })),
    or: attempt(() => new Intl.ListFormat(locale, { type: "disjunction" })),
  };

  const number = (n: number): string =>
    numbers?.format(n) ?? String(Math.round(n * 10) / 10).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

  const date = (ms: number, clock: Clock): string => {
    const d = local(ms, clock);
    return (
      dates?.format(d) ??
      `${d.getUTCDate()} ${ENGLISH_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`
    );
  };

  const dateTime = (ms: number, clock: Clock): string => {
    const d = local(ms, clock);
    return (
      dateTimes?.format(d) ??
      `${date(ms, clock)}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`
    );
  };

  const ago = (ms: number, clock: Clock): string => {
    const past = clock.nowMs - ms;
    if (past < 0 || relative === null) return dateTime(ms, clock);
    if (past < MINUTE) return relative.format(0, "second");
    if (past < HOUR) return relative.format(-Math.floor(past / MINUTE), "minute");
    if (past < DAY) return relative.format(-Math.floor(past / HOUR), "hour");
    const days = daysAgo(ms, clock);
    if (days < 30) return relative.format(-Math.max(days, 1), "day");
    return dateTime(ms, clock);
  };

  return {
    locale,
    number,
    percent: (p) => percents?.format(p / 100) ?? `${number(p)}%`,
    size: (bytes) => {
      if (bytes < 1000) return units.byte?.format(bytes) ?? `${number(bytes)} bytes`;
      const names = ["kilobyte", "megabyte", "gigabyte", "terabyte"] as const;
      const short = ["KB", "MB", "GB", "TB"] as const;
      let value = bytes / 1000;
      let step = 0;
      while (value >= 1000 && step < names.length - 1) {
        value /= 1000;
        step += 1;
      }
      const rounded = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
      return (
        units[names[step] as (typeof names)[number]]?.format(rounded) ??
        `${number(rounded)} ${short[step]}`
      );
    },
    date,
    dateTime,
    ago,
    day: (ms, clock) => {
      const days = daysAgo(ms, clock);
      if (relative !== null && (days === 0 || days === 1)) {
        return upperFirst(relative.format(-days, "day"), locale);
      }
      return date(ms, clock);
    },
    list: (items, kind = "and") => {
      const format = lists[kind];
      if (format !== null) return format.format(items);
      if (items.length <= 1) return items.join("");
      const word = kind === "and" ? "and" : "or";
      return `${items.slice(0, -1).join(", ")} ${word} ${items[items.length - 1]}`;
    },
  };
}
