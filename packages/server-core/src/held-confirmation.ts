/**
 * Held-content confirmation (machine-interface section 4.4, FR-069, FR-138).
 *
 * A `confirm-held` request has passed Table R and its acceptance commit before this job starts,
 * so it is answered only in the current epoch, and never while a reconcile is open (check 12).
 *
 * ```text
 * for each distinct named hash, in request order:
 *   commit { pins: [hash] }     one atomic step: the pin, and rule 13's check that the bytes are held
 *     receipt         --> held
 *     content-gone    --> not-held, nothing recorded
 *     precondition-failed --> read the head again and commit again (FR-124)
 * send held-confirmation        one result per distinct hash, only after every commit returned
 * ```
 *
 * - Each hash is pinned in its own commit, so one hash the vault lost cannot keep another from
 *   being pinned. The pin keeps the content for at least one further retention window, as a
 *   `matched-history` match does (FR-069).
 * - A hash is answered `held` only after the commit that pinned it returned a receipt. Anything
 *   but a receipt or `content-gone` is not a result this job can trust (rule M7), so the job waits.
 * - Three failed preconditions in a row for one hash give up as an acceptance does: the owner is
 *   alerted and the device gets `sync-unavailable`, so it removes nothing (FR-138).
 * - A pin changes no journal entry, file or position, so the answer's `seen` is the head read.
 */
import type {
  ConfirmHeldRequest,
  ConfirmHeldResponse,
  ContentHash,
  EpochId,
  HistoryCheck,
  Seq,
  VaultId,
} from "@obsidockd/protocol";
import type { PlannedServerEffect } from "./effects.js";
import type { Audience } from "./journal/positions.js";
import {
  type Addressee,
  type Advance,
  alertEffect,
  finished,
  position,
  rejection,
  type StepContext,
  sendEffect,
  stamp,
} from "./pipeline.js";
import type { RequestFacts, RequestFactsQuery } from "./ports/index.js";

/** Failed preconditions in a row on one pin before the job gives up (FR-124). */
export const MAX_PIN_ATTEMPTS = 3;
export const PIN_RECHECK_EXHAUSTED = "commit-recheck-exhausted";

export interface HeldSession {
  readonly to: Addressee;
  readonly audience: Audience;
  readonly epoch: EpochId;
  /** Reads the head again after a failed precondition. Its Table R facts are not used. */
  readonly query: RequestFactsQuery;
}

export interface HeldJob {
  readonly session: HeldSession;
  readonly stage: "pinning" | "reading-head";
  /** Distinct hashes in request order. */
  readonly hashes: readonly ContentHash[];
  /** Index into `hashes` of the pin in flight. */
  readonly next: number;
  readonly attempts: number;
  readonly head: { readonly seq: Seq; readonly check: HistoryCheck };
  readonly results: readonly ConfirmHeldResponse["results"][number][];
}

function pinCommit(job: HeldJob): PlannedServerEffect {
  const hash = job.hashes[job.next] as ContentHash;
  return {
    kind: "commit",
    transaction: {
      vault: job.session.audience.vault as VaultId,
      expect: { head: job.head.seq, files: [] },
      pins: [hash],
    },
  };
}

/**
 * Starts confirming the request's hashes. `head` is the vault's head after the acceptance commit.
 */
export function startHeldConfirmation(
  session: HeldSession,
  request: ConfirmHeldRequest,
  head: { readonly seq: Seq; readonly check: HistoryCheck },
  ctx: StepContext,
): Advance<HeldJob> {
  const hashes = [...new Set(request.hashes)];
  const job: HeldJob = {
    session,
    stage: "pinning",
    hashes,
    next: 0,
    attempts: 0,
    head,
    results: [],
  };
  if (hashes.length === 0) return answer(job, ctx);
  return { job, plan: [pinCommit(job)] };
}

function isHeadFacts(value: unknown): value is { facts: RequestFacts } {
  if (typeof value !== "object" || value === null) return false;
  const facts = (value as { facts?: unknown }).facts;
  return typeof facts === "object" && facts !== null && "vault" in facts;
}

export function advanceHeldConfirmation(
  job: HeldJob,
  effect: string,
  value: unknown,
  ctx: StepContext,
): Advance<HeldJob> {
  if (job.stage === "reading-head") {
    if (effect !== "read-request-facts" || !isHeadFacts(value)) return { job, plan: [] };
    const vault = value.facts.vault;
    if (vault === null) return { job, plan: [] };
    const next: HeldJob = {
      ...job,
      stage: "pinning",
      head: { seq: vault.head, check: vault.headCheck },
    };
    return { job: next, plan: [pinCommit(next)] };
  }
  if (effect !== "commit") return { job, plan: [] };
  const hash = job.hashes[job.next] as ContentHash;
  if (value === "precondition-failed") {
    const attempts = job.attempts + 1;
    if (attempts >= MAX_PIN_ATTEMPTS) return exhausted(job, ctx);
    return {
      job: { ...job, stage: "reading-head", attempts },
      plan: [{ kind: "read-request-facts", query: job.session.query }],
    };
  }
  let state: "held" | "not-held";
  if (value === "content-gone") state = "not-held";
  else if (typeof value === "object" && value !== null) state = "held";
  else return { job, plan: [] };
  const next: HeldJob = {
    ...job,
    next: job.next + 1,
    attempts: 0,
    results: [...job.results, { hash, state }],
  };
  if (next.next >= next.hashes.length) return answer(next, ctx);
  return { job: next, plan: [pinCommit(next)] };
}

function answer(job: HeldJob, ctx: StepContext): Advance<HeldJob> {
  const { session } = job;
  const port = ctx.config.cryptoPort;
  const response: ConfirmHeldResponse = {
    ...stamp(port, session.to, session.epoch, true),
    kind: "held-confirmation",
    results: [...job.results],
    seen: position(port, session.audience, session.epoch, job.head),
  };
  return finished([sendEffect(session.to.connection, response)]);
}

function exhausted(job: HeldJob, ctx: StepContext): Advance<HeldJob> {
  const { session } = job;
  const base = stamp(ctx.config.cryptoPort, session.to, session.epoch, true);
  return finished([
    alertEffect({
      kind: "commit-recheck-exhausted",
      vault: session.audience.vault as VaultId,
      operationId: null,
    }),
    sendEffect(session.to.connection, rejection(base, "sync-unavailable", PIN_RECHECK_EXHAUSTED)),
  ]);
}
