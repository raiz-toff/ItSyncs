/**
 * The name of a conflict copy (specs/004-path-rules, rule 11): the original's name, then in round
 * brackets the word "conflict", whose device the copy came from, and when. It reads at a glance,
 * sorts beside the original, keeps the ending, and every platform can hold it.
 *
 *   plan.md  ->  plan (conflict from Pixel 8, 2026-12-02 14.05).md
 */
import type { ConflictCopyPathPolicy, RevisionId, VaultPath } from "@obsidockd/protocol";
import { MAX_NAME_BYTES, MAX_PATH_UNITS, utf8Bytes } from "./paths.js";
import { cutToBytes } from "./platforms.js";
import { codePoints, isIgnorable, textOf, toNfc } from "./unicode.js";

const COPY_ATTEMPTS = 16;
const ATTEMPTS_BESIDE = 8;
/** From this attempt on the name carries the revision, which no other copy has. */
const FIRST_WITH_REVISION = 6;
/** The longest device name inside a copy's name, in characters. */
const DEVICE_NAME_LENGTH = 40;
/** The longest ending that is kept as one: a longer one is part of the name. */
const ENDING_BYTES = 32;

/** The moment of the conflict as a calendar shows it where the person is. No clock is read here. */
export interface CopyTime {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

const MINUTE_MS = 60_000;
const DAY_MINUTES = 1_440;

/**
 * The calendar's date and time of a moment, by arithmetic alone: milliseconds since 1970 in UTC,
 * and how many minutes the person's clock is ahead of UTC (345 in Kathmandu, -300 in New York in
 * winter). For a core that may not read a clock or ask the engine for a date.
 */
export function copyTimeOf(epochMs: number, minutesAheadOfUtc = 0): CopyTime {
  const minutes = Math.floor(epochMs / MINUTE_MS) + minutesAheadOfUtc;
  const days = Math.floor(minutes / DAY_MINUTES);
  const inDay = minutes - days * DAY_MINUTES;
  // Days to a date of the Gregorian calendar, in eras of 400 years that start on 1 March.
  const shifted = days + 719_468;
  const era = Math.floor(shifted / 146_097);
  const dayOfEra = shifted - era * 146_097;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1_460) +
      Math.floor(dayOfEra / 36_524) -
      Math.floor(dayOfEra / 146_096)) /
      365,
  );
  const dayOfYear =
    dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const monthFromMarch = Math.floor((5 * dayOfYear + 2) / 153);
  const month = monthFromMarch < 10 ? monthFromMarch + 3 : monthFromMarch - 9;
  return {
    year: yearOfEra + era * 400 + (month <= 2 ? 1 : 0),
    month,
    day: dayOfYear - Math.floor((153 * monthFromMarch + 2) / 5) + 1,
    hour: Math.floor(inDay / 60),
    minute: inDay % 60,
  };
}

/** What the caller knows about a conflict. Each part is left out of the name when it is not known. */
export interface CopyFacts {
  /** The name of the device whose version the copy holds, as its owner named it. */
  readonly device?: string;
  readonly when?: CopyTime;
}

function folderOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

const isAsciiLetter = (unit: number): boolean =>
  (unit >= 0x41 && unit <= 0x5a) || (unit >= 0x61 && unit <= 0x7a);
const isAsciiDigit = (unit: number): boolean => unit >= 0x30 && unit <= 0x39;

/** A part like `tar` or `excalidraw`: up to ten ASCII letters and digits, a letter among them. */
function looksLikeEnding(part: string): boolean {
  if (part.length < 1 || part.length > 10) return false;
  let letters = 0;
  for (let i = 0; i < part.length; i++) {
    const unit = part.charCodeAt(i);
    if (isAsciiLetter(unit)) letters++;
    else if (!isAsciiDigit(unit)) return false;
  }
  return letters > 0;
}

/**
 * Where a name's ending starts. `note.md` ends in `.md`. A doubled ending stays whole, because
 * programs tell a file's kind by it: `drawing.excalidraw.md`, `backup.tar.gz`. A name that starts
 * with its only dot, like `.gitignore`, has no ending.
 */
export function endingOf(name: string): string {
  const last = name.lastIndexOf(".");
  if (last <= 0 || utf8Bytes(name.slice(last)) > ENDING_BYTES) return "";
  const before = name.lastIndexOf(".", last - 1);
  if (before > 0 && looksLikeEnding(name.slice(before + 1, last))) {
    const doubled = name.slice(before);
    if (looksLikeEnding(name.slice(last + 1)) && utf8Bytes(doubled) <= ENDING_BYTES) return doubled;
  }
  return name.slice(last);
}

const NOT_IN_A_NAME = '<>:"|?*\\/#^[]';
const JOINERS = [0x200c, 0x200d, 0xfe0f];

/** A device's name as a file name can carry it on every platform, or "" when nothing is left. */
function deviceName(given: string): string {
  const points: number[] = [];
  for (const point of codePoints(toNfc(given))) {
    const space = point <= 0x20 || point === 0x7f || point === 0xa0;
    if (point >= 0xd800 && point <= 0xdfff) continue;
    if (isIgnorable(point) && !JOINERS.includes(point)) continue;
    if (point < 0x80 && NOT_IN_A_NAME.includes(String.fromCharCode(point))) continue;
    // Commas divide the parts of the copy's name.
    if (space || point === 0x2c) {
      if (points.length > 0 && points[points.length - 1] !== 0x20) points.push(0x20);
      continue;
    }
    points.push(point);
  }
  let out = textOf(points);
  if (points.length > DEVICE_NAME_LENGTH) {
    // Four bytes are the most one character takes.
    out = cutToBytes(out, utf8Bytes(textOf(points.slice(0, DEVICE_NAME_LENGTH))));
  }
  let end = out.length;
  while (end > 0 && (out.charCodeAt(end - 1) === 0x20 || out.charCodeAt(end - 1) === 0x2e)) end--;
  // Marks may stand beside other letters now.
  return toNfc(out.slice(0, end));
}

const two = (value: number): string => (value < 10 ? `0${value}` : `${value}`);

function whole(value: number, from: number, to: number): boolean {
  return Number.isInteger(value) && value >= from && value <= to;
}

/** `2026-12-02 14.05`: sorts by time, and has no colon, which Windows and Android do not take. */
function timeText(when: CopyTime | undefined): string {
  if (when === undefined) return "";
  const { year, month, day, hour, minute } = when;
  const good =
    whole(year, 1000, 9999) &&
    whole(month, 1, 12) &&
    whole(day, 1, 31) &&
    whole(hour, 0, 23) &&
    whole(minute, 0, 59);
  return good ? `${year}-${two(month)}-${two(day)} ${two(hour)}.${two(minute)}` : "";
}

/** What stands in the brackets. */
function label(revision: string, attempt: number, device: string, time: string): string {
  let out = attempt === 0 ? "conflict" : `conflict ${attempt + 1}`;
  if (device !== "") out += ` from ${device}`;
  if (time !== "") out += `, ${time}`;
  if (attempt >= FIRST_WITH_REVISION) out += `, ${revision}`;
  return out;
}

/**
 * The name of a conflict copy of the file `name`, for one attempt of 0 to 15.
 *
 * - Attempt 0 is the plain name. Attempts 1 to 5 count: "conflict 2", "conflict 3".
 * - From attempt 6 on the name also carries the copy's revision, which no other copy has, so a name
 *   is free in the same folder however many copies lie there already.
 * - The name is at most 255 bytes long and the whole path at most 1,024 characters. When it would
 *   be longer, the original's name is cut, never its ending, the device or the time, and never in
 *   the middle of a letter with its marks or of an emoji.
 */
export function conflictCopyName(
  name: string,
  revision: RevisionId,
  attempt: number,
  facts: CopyFacts = {},
  /** The characters the folder leaves of the longest path. */
  room: number = MAX_PATH_UNITS,
): string {
  if (!Number.isInteger(attempt) || attempt < 0 || attempt >= COPY_ATTEMPTS) {
    throw new RangeError(`conflict-copy attempt ${attempt} is outside 0 to 15`);
  }
  const ending = endingOf(name);
  let stem = name.slice(0, name.length - ending.length);
  while (stem.endsWith(" ")) stem = stem.slice(0, -1);
  const time = timeText(facts.when);
  const fits = (device: string): string | null => {
    const end = `(${label(revision, attempt, device, time)})${ending}`;
    // One byte and one character are for the space between the name and the bracket.
    const bytes = MAX_NAME_BYTES - utf8Bytes(end) - 1;
    const units = room - end.length - 1;
    if (stem === "") return bytes >= -1 && units >= -1 ? end : null;
    let cut = cutToBytes(stem, Math.max(0, bytes));
    while (cut.length > Math.max(0, units)) cut = cutToBytes(cut, utf8Bytes(cut) - 1);
    while (cut.endsWith(" ")) cut = cut.slice(0, -1);
    return cut === "" ? null : `${cut} ${end}`;
  };
  const device = facts.device === undefined ? "" : deviceName(facts.device);
  return fits(device) ?? fits("") ?? lastResort(revision, attempt, ending, room);
}

/**
 * The name when not even the bracket fits beside the ending, as in a very deep folder: the attempt
 * and the revision, or the revision alone, always with the ending, within the room the folder
 * leaves and the longest name. Only when the room cannot hold the ending and one character more is
 * the ending left out.
 */
function lastResort(revision: string, attempt: number, ending: string, room: number): string {
  const left = Math.min(room - ending.length, MAX_NAME_BYTES - utf8Bytes(ending));
  if (left < 1) return revision.slice(0, Math.max(1, Math.min(room, MAX_NAME_BYTES)));
  for (const text of [`conflict ${attempt + 1} ${revision}`, revision]) {
    if (text.length <= left) return `${text}${ending}`;
  }
  return `${revision.slice(0, left)}${ending}`;
}

/**
 * Names conflict copies (table-h-interfaces section 2): attempts 0 to 7 beside the original, 8 to 14
 * one folder higher each, and 15 at the top of the vault.
 */
export class ConflictCopyPaths implements ConflictCopyPathPolicy {
  /**
   * `facts` is what the caller knows of the conflict. The port has no place for it yet, so a caller
   * that goes by the port alone gets the name without device and time.
   */
  candidate(
    original: VaultPath,
    copyRevision: RevisionId,
    attempt: number,
    facts: CopyFacts = {},
  ): VaultPath {
    if (!Number.isInteger(attempt) || attempt < 0 || attempt >= COPY_ATTEMPTS) {
      throw new RangeError(`conflict-copy attempt ${attempt} is outside 0 to 15`);
    }
    let folder = attempt === COPY_ATTEMPTS - 1 ? "" : folderOf(original);
    for (let up = ATTEMPTS_BESIDE; up <= attempt; up++) folder = folderOf(folder);
    const name = original.slice(original.lastIndexOf("/") + 1);
    const room = MAX_PATH_UNITS - (folder === "" ? 0 : folder.length + 1);
    const file = conflictCopyName(name, copyRevision, attempt, facts, room);
    return (folder === "" ? file : `${folder}/${file}`) as VaultPath;
  }
}
