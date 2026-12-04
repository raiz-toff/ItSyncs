/**
 * Pull serving (FR-009, FR-047, FR-054, FR-055).
 *
 * The store returns only flushed entries, in sequence order, and counts what remains, so the
 * machine never subtracts sequences (rule N4). Two paging rules belong to the machine:
 *
 * - A page that would end inside a folder move after other entries stops before that move, so the
 *   device's cursor can advance past the whole entries it received.
 * - A folder move that spans pages is delivered on pages that hold only its members. Such a page's
 *   `end` equals its `start` and its `continuation` names the position inside the entry, so no
 *   page offers a cursor inside an entry (wire-protocol section 5). The continuation pull names
 *   the same cursor and the member offset.
 *
 * Page size divides the journal and limits nothing else: there is no limit on files or entries.
 */
import {
  type EpochId,
  type JournalEntry as PresentableEntry,
  type PresentedEntry,
  type PullPage,
  type PullRequest,
  type SafeCount,
  type Seq,
  toSafeCount,
} from "@obsidockd/protocol";
import type { PlannedServerEffect } from "./effects.js";
import type { Audience } from "./journal/positions.js";
import {
  type Addressee,
  type Advance,
  finished,
  position,
  type StepContext,
  sendEffect,
  stamp,
} from "./pipeline.js";
import type { PageFacts, PageQuery, PositionRecord } from "./ports/index.js";
import { presentAtVersion } from "./versions.js";

/** The largest page the server serves in one response, in entries and folder-move members. */
export const MAX_PAGE_SIZE = 1000;

export interface PullSession {
  readonly to: Addressee;
  readonly audience: Audience;
  readonly epoch: EpochId;
  readonly floor: Seq;
}

type Stage = "find-entry" | "reading" | "trimming";

export interface PullJob {
  readonly session: PullSession;
  readonly stage: Stage;
  /** The cursor's own position, which a page that continues a folder move starts and ends at. */
  readonly start: PositionRecord | null;
  readonly query: PageQuery;
}

function pageSizeOf(requested: number | null): SafeCount | null {
  if (requested === null) return null;
  return toSafeCount(Math.min(Math.max(requested, 1), MAX_PAGE_SIZE));
}

function readPage(query: PageQuery): PlannedServerEffect {
  return { kind: "read-page", query };
}

export function startPull(session: PullSession, request: PullRequest): Advance<PullJob> {
  const after = (request.cursor as NonNullable<PullRequest["cursor"]>).seq;
  const pageSize = pageSizeOf(request.pageSize);
  const vault = session.audience.vault;
  if (request.memberOffset !== null && request.memberOffset > 0) {
    // Find the entry the continuation is inside: the first one after the cursor. Reading one
    // member past the offset shows whether that entry is a folder move that long.
    const query: PageQuery = {
      vault,
      after,
      memberOffset: null,
      pageSize: toSafeCount(request.memberOffset + 1),
    };
    const job: PullJob = {
      session,
      stage: "find-entry",
      start: null,
      query: { vault, after, memberOffset: toSafeCount(request.memberOffset), pageSize },
    };
    return { job, plan: [readPage(query)] };
  }
  const query: PageQuery = { vault, after, memberOffset: null, pageSize };
  return { job: { session, stage: "reading", start: null, query }, plan: [readPage(query)] };
}

function isPageFacts(value: unknown): value is PageFacts {
  if (typeof value !== "object" || value === null) return false;
  const page = value as Partial<PageFacts>;
  return (
    Array.isArray(page.entries) &&
    typeof page.head === "object" &&
    typeof page.start === "object" &&
    typeof page.end === "object" &&
    typeof page.more === "boolean"
  );
}

/** Units a page spends on an entry: one, or one per folder-move member delivered. */
function units(entry: PresentableEntry): number {
  return entry.members.length === 0 ? 1 : entry.members.length;
}

export function advancePull(job: PullJob, value: unknown, ctx: StepContext): Advance<PullJob> {
  if (!isPageFacts(value)) return { job, plan: [] };
  switch (job.stage) {
    case "find-entry": {
      const entry = value.entries[0];
      const offset = job.query.memberOffset ?? 0;
      const valid =
        entry !== undefined && entry.kind === "folder-move" && offset < entry.members.length;
      // An offset that names no folder move after the cursor is ignored, and the page starts there.
      const query: PageQuery = valid
        ? { ...job.query, after: (entry as PresentableEntry).seq }
        : { ...job.query, memberOffset: null };
      return {
        job: { ...job, stage: "reading", start: value.start, query },
        plan: [readPage(query)],
      };
    }
    case "reading": {
      const last = value.entries[value.entries.length - 1];
      if (value.continuation !== null && value.entries.length > 1 && last !== undefined) {
        // Stop before the folder move that would split, so whole entries come first.
        const before = value.entries.slice(0, -1);
        const used = before.reduce((total, entry) => total + units(entry), 0);
        const query: PageQuery = { ...job.query, pageSize: toSafeCount(Math.max(1, used)) };
        return {
          job: { ...job, stage: "trimming", start: job.start ?? value.start, query },
          plan: [readPage(query)],
        };
      }
      return answer(job, value, ctx);
    }
    case "trimming":
      return answer(job, value, ctx);
    default:
      return job.stage satisfies never;
  }
}

function answer(job: PullJob, page: PageFacts, ctx: StepContext): Advance<PullJob> {
  const { session } = job;
  const port = ctx.config.cryptoPort;
  const start = job.start ?? page.start;
  const at = (record: PositionRecord) => position(port, session.audience, session.epoch, record);
  const entries = page.entries.map((entry) =>
    presentEntry(ctx, session.to.version, session.epoch, entry),
  );
  const response: PullPage = {
    ...stamp(port, session.to, session.epoch, true),
    kind: "pull-page",
    start: at(start),
    end: page.continuation === null ? at(page.end) : at(start),
    entries,
    more: page.more,
    remainingBeforePage: page.remainingBeforePage,
    head: at(page.head),
    floor: session.floor,
    continuation: page.continuation,
  };
  return finished([sendEffect(session.to.connection, response)]);
}

/**
 * One journal entry in the form of the version that requested the page (FR-089). The entry is
 * the same version-neutral entry for every version: its kind, sequence, revisions and order do not
 * depend on who reads it, and every revision reference takes the response's epoch (A3). Only the
 * codec of the requesting version shapes it.
 */
export function presentEntry(
  ctx: Pick<StepContext, "config">,
  version: number,
  epoch: EpochId,
  entry: PresentableEntry,
): PresentedEntry {
  return presentAtVersion(ctx.config.versions, version, { ...entry, epoch });
}
