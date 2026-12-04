/**
 * Numbers, sizes and times as the interface writes them. The clock is an argument, so a tree is the
 * same every time it is built from the same facts.
 */

export interface Clock {
  readonly nowMs: number;
  /** Minutes east of UTC where the person is. */
  readonly offsetMinutes: number;
  /**
   * How the person writes dates and times: a BCP 47 tag such as "de" or "en-US". Absent, or a tag
   * the runtime does not know: the form that can't be misread, "5 Mar 2026, 14:02".
   */
  readonly locale?: string;
}

export interface TimeText {
  /** For the `datetime` attribute. */
  readonly iso: string;
  /** What is shown. */
  readonly shown: string;
  /** The exact time, shown on hover and read by screen readers. */
  readonly exact: string;
}

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function count(n: number): string {
  return String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** One sentence for one, another for any other number. Sentences are never joined from parts. */
export function plural(n: number, one: string, many: string): string {
  return (n === 1 ? one : many).replaceAll("{n}", count(n));
}

export function bytes(n: number): string {
  if (n < 1000) return plural(n, "{n} byte", "{n} bytes");
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const digits = value < 10 ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value));
  return `${digits} ${units[unit]}`;
}

function local(ms: number, clock: Clock): Date {
  return new Date(ms + clock.offsetMinutes * MINUTE);
}

const two = (n: number): string => String(n).padStart(2, "0");

const FORMATS = new Map<string, Intl.DateTimeFormat | null>();

/** The person's own way to write a date, a time, or both. Null when there is none to use. */
function inLocale(clock: Clock, part: "date" | "both"): Intl.DateTimeFormat | null {
  if (clock.locale === undefined || clock.locale === "") return null;
  const key = `${part} ${clock.locale}`;
  let format = FORMATS.get(key);
  if (format === undefined) {
    try {
      // The date is already moved to the person's time, so it is read as UTC.
      format = new Intl.DateTimeFormat(clock.locale, {
        dateStyle: "medium",
        ...(part === "both" ? { timeStyle: "short" as const } : {}),
        timeZone: "UTC",
      });
    } catch {
      format = null;
    }
    FORMATS.set(key, format);
  }
  return format;
}

function dateText(d: Date, clock?: Clock): string {
  const own = clock === undefined ? null : inLocale(clock, "date");
  if (own !== null) return own.format(d);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function clockText(d: Date): string {
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}

export function exactTime(ms: number, clock: Clock): string {
  const d = local(ms, clock);
  const own = inLocale(clock, "both");
  if (own !== null) return own.format(d);
  return `${dateText(d)}, ${clockText(d)}`;
}

function daysAgo(ms: number, clock: Clock): number {
  const offset = clock.offsetMinutes * MINUTE;
  return Math.floor((clock.nowMs + offset) / DAY) - Math.floor((ms + offset) / DAY);
}

/** "Today", "Yesterday" or the date: the heading of a day's rows. */
export function dayText(ms: number, clock: Clock): string {
  const days = daysAgo(ms, clock);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return dateText(local(ms, clock), clock);
}

export function relativeTime(ms: number, clock: Clock): string {
  const past = clock.nowMs - ms;
  if (past < 0) return exactTime(ms, clock);
  if (past < MINUTE) return "less than a minute ago";
  if (past < HOUR) {
    return plural(Math.floor(past / MINUTE), "{n} minute ago", "{n} minutes ago");
  }
  if (past < DAY) return plural(Math.floor(past / HOUR), "{n} hour ago", "{n} hours ago");
  const days = daysAgo(ms, clock);
  if (days <= 1) return "yesterday";
  if (days < 30) return plural(days, "{n} day ago", "{n} days ago");
  return exactTime(ms, clock);
}

export function relative(ms: number, clock: Clock): TimeText {
  return {
    iso: new Date(ms).toISOString(),
    shown: relativeTime(ms, clock),
    exact: exactTime(ms, clock),
  };
}

export function exact(ms: number, clock: Clock): TimeText {
  return { ...relative(ms, clock), shown: exactTime(ms, clock) };
}

/** Cuts a long name in the middle, so that its start and its ending stay readable. */
export function cutMiddle(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const tail = Math.floor((max - 1) / 2);
  return `${chars.slice(0, max - 1 - tail).join("")}…${chars.slice(chars.length - tail).join("")}`;
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
