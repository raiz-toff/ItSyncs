/**
 * The request pipeline (machine-interface section 4.4, FR-013, FR-015, FR-017, FR-086, FR-104).
 *
 * ```text
 * receive --> authenticate --> read-request-facts --> evaluate Table R
 *   rejected: optional commit (hold, or the rejection recorded for the device), alert, send
 *   accepted: commit acceptance, then handle by kind
 * ```
 *
 * Authentication always runs first, so the token decides whether a rejection may be recorded.
 * Check 4a rejects for that device alone: its rejection is recorded and the owner alerted, and no
 * hold begins (FR-079). Check 4b commits `restore-suspected` with the request's epochs as
 * `SyncHold.evidenceEpochs` in the same commit as the device's rejection, alerts the owner, and
 * only then answers (FR-080, FR-116). After a replaced secret, `evaluateChecks` answers a value
 * that fails 4a as the note to Table R requires (FR-010).
 * A rejection changes nothing but the device's `lastContactAt` and `lastRejection`, and the hold
 * check 4b names (INV-8). Acceptance commits the counter, the request digest, the declared cursor
 * and the report, with the contact time, `cursorAdvancedAt` when the cursor advances, and
 * `reconcileOpen` cleared by a pull. Every response carries the current epoch and a version.
 * A cold-start request declares no cursor. A cold-start begin's acceptance commit is the one that
 * issues its lineage, and a repeated begin commits nothing (`cold-start.ts`).
 */
import {
  type ColdStartBeginRequest,
  type ConfirmHeldRequest,
  type ContentHash,
  type CryptoPort,
  canonicalRequest,
  type DecodedRequest,
  type DeviceId,
  type EpochId,
  isColdStartKind,
  type LineageId,
  type ManifestRequest,
  type OfferRequest,
  type PullRequest,
  type PushRequest,
  type ReportResponse,
  type RequestStage1,
  readStage1,
  type Seq,
  type SequencedRequest,
  sha256,
  sha256ContentHash,
  toByteSize,
  type VaultId,
} from "@obsidockd/protocol";
import { base64Decode } from "./base64.js";
import {
  type Accepted as AcceptedVerdict,
  type AuthView,
  type CheckVerdict,
  evaluateChecks,
  type Rejected,
} from "./checks/table-r.js";
import {
  advanceManifest,
  begunDevice,
  begunPlan,
  type IssuedLineage,
  issuedRecords,
  issueLineage,
  lineageToRead,
  type ManifestJob,
  repeatPlan,
  startManifest,
  startOffers,
} from "./cold-start.js";
import { inlineContentOf } from "./config.js";
import { flagsAfterAcceptance } from "./device-state.js";
import type { ConnectionId, PlannedServerEffect } from "./effects.js";
import {
  advanceHeldConfirmation,
  type HeldJob,
  startHeldConfirmation,
} from "./held-confirmation.js";
import { genesisPosition } from "./journal/positions.js";
import {
  advancePush,
  type PushJob,
  type Session,
  startPush,
  unopenedVault,
} from "./operation-pipeline.js";
import {
  type Addressee,
  type Advance,
  alertEffect,
  answerVersion,
  finished,
  position,
  rejection,
  type StepContext,
  sendEffect,
  stamp,
} from "./pipeline.js";
import type {
  CommitTransaction,
  ContentBytes,
  DeviceRecord,
  OwnerAlert,
  RequestFacts,
  RequestFactsQuery,
  ServerMeta,
  StoreContent,
  Vault,
} from "./ports/index.js";
import { advancePull, type PullJob, startPull } from "./pull.js";
import { heldMeta, syncHold } from "./sync-hold.js";
import { decodeAtVersion } from "./versions.js";

export const MAX_ACCEPT_ATTEMPTS = 3;
export const RECHECK_EXHAUSTED = "commit-recheck-exhausted";

/** A request as read once, before anything about it is decided. */
export interface ReadRequest {
  readonly connection: ConnectionId;
  readonly token: string | null;
  readonly body: unknown;
  readonly stage1: RequestStage1;
  readonly vault: VaultId | null;
}

export function readRequest(connection: ConnectionId, token: unknown, body: unknown): ReadRequest {
  const stage1 = readStage1(body);
  return {
    connection,
    token: typeof token === "string" ? token : null,
    body,
    stage1,
    vault: stage1.vault.kind === "value" ? stage1.vault.value : null,
  };
}

function readValue<T>(field: { readonly kind: string; readonly value?: T }): T | null {
  return field.kind === "value" && field.value !== undefined ? field.value : null;
}

/** The records Table R needs: every epoch, lineage and position the request carries. */
export function factsQuery(
  request: ReadRequest,
  device: DeviceId,
  extraLineages: readonly LineageId[] = [],
): RequestFactsQuery | null {
  const { stage1, vault } = request;
  if (vault === null) return null;
  const epoch = readValue(stage1.epoch);
  const lineage = readValue(stage1.lineage);
  const prior = readValue(stage1.priorLineage);
  const cursor = readValue(stage1.cursor);
  const seen = readValue(stage1.seen);
  const epochs = [epoch?.epoch, lineage?.epoch, prior?.epoch, cursor?.epoch, seen?.epoch].filter(
    (value): value is EpochId => value !== undefined,
  );
  const lineages = [lineage?.lineage, prior?.lineage, ...extraLineages].filter(
    (value): value is LineageId => value !== undefined,
  );
  const positions = [cursor?.seq, seen?.seq].filter((value): value is Seq => value !== undefined);
  return {
    vault,
    device,
    epochs: [...new Set(epochs)],
    lineages: [...new Set(lineages)],
    positions: [...new Set(positions)],
    coldStartId: readValue(stage1.coldStartId),
  };
}

export function addresseeOf(
  request: ReadRequest,
  device: DeviceId | null,
  supported: readonly number[],
): Addressee {
  return {
    connection: request.connection,
    vault: request.vault,
    device,
    version: answerVersion(readValue(request.stage1.version), supported),
    counter: readValue(request.stage1.counter),
  };
}

export function decodeStage2(request: ReadRequest, ctx: StepContext): DecodedRequest | null {
  return decodeAtVersion(ctx.config.versions, readValue(request.stage1.version), request.body);
}

/** What the answer to an authentication result is when no facts may be read. */
export function authView(value: unknown): AuthView {
  const auth = value as { kind?: unknown; device?: unknown; issuedUnderEpoch?: unknown };
  if (auth?.kind === "valid" && typeof auth.device === "string") {
    return {
      kind: "valid",
      device: auth.device,
      issuedUnderEpoch: auth.issuedUnderEpoch as EpochId,
    };
  }
  return { kind: "invalid" };
}

/**
 * While held, checks 1 and 2 still come first, and every other request is answered
 * `sync-unavailable` naming the hold (FR-080, SP-164). Nothing is read or recorded.
 */
export function heldAnswer(
  request: ReadRequest,
  auth: AuthView,
  ctx: StepContext,
): PlannedServerEffect {
  const supported = ctx.config.versions.supportedVersions();
  const version = readValue(request.stage1.version);
  const to = addresseeOf(request, null, supported);
  const base = stamp(null, to, ctx.epoch, false);
  if (version === null || !supported.includes(version)) {
    return sendEffect(request.connection, rejection(base, "version-unsupported", null, supported));
  }
  if (auth.kind !== "valid")
    return sendEffect(request.connection, rejection(base, "not-authorized"));
  return sendEffect(request.connection, rejection(base, "sync-unavailable", ctx.held ?? "held"));
}

function alertFor(verdict: Rejected, vault: VaultId | null): OwnerAlert | null {
  if (verdict.alert === null) return null;
  if (verdict.alert === "restore-suspected") return { kind: "restore-suspected", vault };
  if (vault === null || verdict.device === null) return null;
  return { kind: verdict.alert, vault, device: verdict.device };
}

/**
 * The effects of a rejection (FR-015). With a valid token the rejection code and contact time are
 * recorded for the device, and check 4b's hold begins, in one commit. Nothing else changes.
 */
export function rejectionPlan(
  request: ReadRequest,
  verdict: Rejected,
  facts: RequestFacts | null,
  ctx: StepContext,
  record: boolean,
): PlannedServerEffect[] {
  const supported = ctx.config.versions.supportedVersions();
  const to = addresseeOf(request, verdict.device, supported);
  const epoch = facts?.meta.currentEpoch ?? ctx.epoch;
  const signed = verdict.device !== null && facts !== null;
  const base = stamp(ctx.config.cryptoPort, to, epoch, signed);
  const plan: PlannedServerEffect[] = [];
  const vault = request.vault;
  if (record && facts !== null && vault !== null) {
    const transaction = rejectionCommit(vault, verdict, facts, ctx);
    if (transaction !== null) plan.push({ kind: "commit", transaction });
  }
  const alert = alertFor(verdict, vault);
  if (alert !== null) plan.push(alertEffect(alert));
  plan.push(
    sendEffect(
      request.connection,
      rejection(base, verdict.code, verdict.reason, verdict.supportedVersions),
    ),
  );
  return plan;
}

function freshDevice(device: DeviceId, vault: VaultId): DeviceRecord {
  return {
    deviceId: device,
    vaultId: vault,
    currentLineage: null,
    lastCounter: null,
    lastRequestDigest: null,
    lastDeclaredCursor: null,
    reconcileOpen: false,
    cursorAdvancedAt: null,
    lastAckAt: null,
    report: null,
    lastContactAt: null,
    lastRejection: null,
    flags: [],
  };
}

function rejectionCommit(
  vault: VaultId,
  verdict: Rejected,
  facts: RequestFacts,
  ctx: StepContext,
): CommitTransaction | null {
  const head = facts.vault?.head ?? (0n as Seq);
  const device =
    verdict.device === null
      ? null
      : {
          ...(facts.device ?? freshDevice(verdict.device, vault)),
          lastContactAt: ctx.nowMs,
          lastRejection: verdict.code,
        };
  const meta: ServerMeta | null =
    verdict.hold === null
      ? null
      : heldMeta(facts.meta, syncHold("restore-suspected", ctx, verdict.hold.evidenceEpochs));
  if (device === null && meta === null) return null;
  return {
    vault,
    expect: { head, files: [] },
    ...(device === null ? {} : { device }),
    ...(meta === null ? {} : { meta }),
  };
}

/**
 * The contents of a push that are kept before its operations are decided, each as one
 * `store-content`. A content is kept only when the server takes content inside a push, an operation
 * of this push names its hash with a size inside the limit, its bytes have that size and that hash
 * (checked here, as the machine checks an uploaded chunk, and again by the store), and the push's
 * contents so far stay inside the limit of one push. Any other content is left unread: its
 * operation is then decided as if nothing had been sent, which answers `content-missing`, and the
 * device uploads it as before.
 */
export function inlineCommands(
  request: PushRequest,
  vault: VaultId,
  from: { readonly device: DeviceId; readonly epoch: EpochId },
  ctx: StepContext,
): StoreContent[] {
  const limits = inlineContentOf(ctx.config);
  const contents = request.contents;
  if (limits === null || contents === undefined || contents.length === 0) return [];
  const named = new Map<ContentHash, number>();
  const name = (ref: { readonly hash: ContentHash; readonly size: number }): void => {
    if (ref.size <= limits.maxContentBytes && !named.has(ref.hash)) named.set(ref.hash, ref.size);
  };
  for (const operation of request.operations) {
    if (operation.kind === "create" || operation.kind === "edit") name(operation.content);
    else if (operation.kind === "conflict-copy") name(operation.content);
    else if (operation.kind === "merge") {
      name(operation.merged);
      name(operation.deviceVersion);
    }
  }
  const kept: ContentBytes[] = [];
  let total = 0;
  for (const { hash, bytes: text } of contents) {
    const size = named.get(hash);
    if (size === undefined) continue;
    // Each content once, however often the push carries it.
    named.delete(hash);
    if (total + size > limits.maxRequestBytes) continue;
    const bytes = base64Decode(text);
    if (bytes === null || bytes.length !== size || sha256ContentHash(bytes) !== hash) continue;
    total += size;
    kept.push({ hash, size: toByteSize(size), bytes });
  }
  return kept.map(({ hash, size, bytes }, index) => ({
    vault,
    hash,
    size,
    // The first effect tells the store what the others bring, so it may keep them all at once.
    source:
      index === 0 && kept.length > 1
        ? { kind: "bytes", bytes, from, ahead: kept.slice(1) }
        : { kind: "bytes", bytes, from },
  }));
}

// The sequenced job.

type Stage =
  | { readonly stage: "authenticating" }
  | { readonly stage: "reading-facts"; readonly auth: AuthView }
  | {
      readonly stage: "accepting";
      readonly auth: AuthView;
      readonly accepted: Accepted;
    }
  /**
   * The contents a push carries are kept, one `store-content` at a time, before any of its
   * operations is decided: so each decision finds its content held, as after an upload.
   */
  | {
      readonly stage: "storing";
      readonly session: Session;
      readonly operations: PushRequest["operations"];
      readonly commands: readonly StoreContent[];
      readonly index: number;
    }
  | { readonly stage: "pushing"; readonly push: PushJob }
  | { readonly stage: "pulling"; readonly pull: PullJob }
  | { readonly stage: "manifest"; readonly manifest: ManifestJob }
  | { readonly stage: "confirming"; readonly held: HeldJob }
  | { readonly stage: "answering" };

interface Accepted {
  readonly request: SequencedRequest;
  readonly facts: RequestFacts;
  readonly floor: Seq;
  readonly vault: Vault;
  readonly device: DeviceRecord;
  /** What a cold-start begin issues, answered after the commit (FR-062). */
  readonly issued: IssuedLineage | null;
}

export interface SequencedJob {
  readonly job: "request";
  readonly request: ReadRequest;
  readonly attempts: number;
  readonly state: Stage;
  /**
   * Lineages read beside those the request names: a cold-start begin reads the device's previous
   * lineage so that it can mark it superseded (FR-062).
   */
  readonly extraLineages?: readonly LineageId[];
}

export function beginSequenced(request: ReadRequest, ctx: StepContext): Advance<SequencedJob> {
  const job: SequencedJob = {
    job: "request",
    request,
    attempts: 0,
    state: { stage: "authenticating" },
  };
  if (request.token === null || request.vault === null) {
    // No token or vault to authenticate: check 1 or 2 answers it, and nothing is recorded.
    return answerUnauthenticated(job, ctx);
  }
  return { job, plan: [{ kind: "authenticate", token: request.token, vault: request.vault }] };
}

function answerUnauthenticated(job: SequencedJob, ctx: StepContext): Advance<SequencedJob> {
  if (ctx.held !== null) return finished([heldAnswer(job.request, { kind: "invalid" }, ctx)]);
  const verdict = evaluate(job.request, { kind: "invalid" }, null, 0n as Seq, ctx) as Rejected;
  return finished(rejectionPlan(job.request, verdict, null, ctx, false));
}

function evaluate(
  request: ReadRequest,
  auth: AuthView,
  facts: RequestFacts | null,
  floor: Seq,
  ctx: StepContext,
): CheckVerdict {
  const decoded = decodeStage2(request, ctx);
  const digest =
    decoded?.kind === "request"
      ? sha256(canonicalRequest(decoded.request as SequencedRequest))
      : null;
  return evaluateChecks({
    request: { sequenced: true, stage1: request.stage1, decoded, digest },
    auth,
    facts,
    floor,
    supportedVersions: ctx.config.versions.supportedVersions(),
    cryptoPort: ctx.config.cryptoPort,
  });
}

export function isRequestFacts(value: unknown): value is { facts: RequestFacts; floor: Seq } {
  if (typeof value !== "object" || value === null) return false;
  const { facts, floor } = value as { facts?: Partial<RequestFacts>; floor?: unknown };
  return (
    typeof floor === "bigint" &&
    typeof facts === "object" &&
    facts !== null &&
    typeof facts.meta === "object" &&
    facts.meta !== null &&
    Array.isArray(facts.epochRecords) &&
    Array.isArray(facts.lineageRecords) &&
    Array.isArray(facts.positionRecords) &&
    typeof facts.plainFilesPending === "boolean"
  );
}

export function advanceSequenced(
  job: SequencedJob,
  effect: string,
  value: unknown,
  ctx: StepContext,
): Advance<SequencedJob> {
  const state = job.state;
  switch (state.stage) {
    case "authenticating": {
      const auth = authView(value);
      if (ctx.held !== null) return finished([heldAnswer(job.request, auth, ctx)]);
      if (auth.kind !== "valid") return answerUnauthenticated(job, ctx);
      const query = factsQuery(job.request, auth.device) as RequestFactsQuery;
      return {
        job: { ...job, state: { stage: "reading-facts", auth } },
        plan: [{ kind: "read-request-facts", query }],
      };
    }
    case "reading-facts": {
      if (effect !== "read-request-facts" || !isRequestFacts(value)) return { job, plan: [] };
      return afterFacts(job, state.auth, value.facts, value.floor, ctx);
    }
    case "accepting":
      if (effect !== "commit") return { job, plan: [] };
      return afterAcceptance(job, state.auth, state.accepted, value, ctx);
    case "storing": {
      if (effect !== "store-content") return { job, plan: [] };
      const index = state.index + 1;
      const command = state.commands[index];
      if (command !== undefined) {
        return {
          job: { ...job, state: { ...state, index } },
          plan: [{ kind: "store-content", command }],
        };
      }
      const next = startPush(state.session, state.operations, ctx);
      return wrap(job, next, (push) => ({ stage: "pushing", push }));
    }
    case "pushing": {
      const next = advancePush(state.push, effect, value, ctx);
      return wrap(job, next, (push) => ({ stage: "pushing", push }));
    }
    case "pulling": {
      const next = advancePull(state.pull, value, ctx);
      return wrap(job, next, (pull) => ({ stage: "pulling", pull }));
    }
    case "manifest": {
      if (effect !== "read-manifest") return { job, plan: [] };
      const next = advanceManifest(state.manifest, value, ctx);
      return wrap(job, next, (manifest) => ({ stage: "manifest", manifest }));
    }
    case "confirming": {
      const next = advanceHeldConfirmation(state.held, effect, value, ctx);
      return wrap(job, next, (held) => ({ stage: "confirming", held }));
    }
    case "answering":
      return finished([]);
    default:
      return state satisfies never;
  }
}

function wrap<Inner>(
  job: SequencedJob,
  next: Advance<Inner>,
  stageOf: (inner: Inner) => Stage,
): Advance<SequencedJob> {
  const { job: inner, ...rest } = next;
  return { ...rest, job: inner === null ? null : { ...job, state: stageOf(inner) } };
}

function afterFacts(
  job: SequencedJob,
  auth: AuthView,
  facts: RequestFacts,
  floor: Seq,
  ctx: StepContext,
): Advance<SequencedJob> {
  const verdict = evaluate(job.request, auth, facts, floor, ctx);
  if (verdict.kind === "rejected") {
    const plan = rejectionPlan(job.request, verdict, facts, ctx, true);
    return {
      job: { ...job, state: { stage: "answering" } },
      plan,
      ...(verdict.hold === null ? {} : { hold: "restore-suspected" as const }),
    };
  }
  const decoded = decodeStage2(job.request, ctx);
  const request = (decoded?.kind === "request" ? decoded.request : null) as SequencedRequest | null;
  const vaultId = job.request.vault as VaultId;
  // An accepted verdict always carries a decoded request.
  if (request === null) return finished([]);
  const before = facts.device ?? freshDevice(verdict.device, vaultId);
  let issued: IssuedLineage | null = null;
  if (request.kind === "cold-start-begin") {
    const begin = beginStep(job, auth, verdict, facts, before, request, ctx);
    if (begin.kind === "advance") return begin.advance;
    issued = begin.issued;
  }
  // A cold-start request declares no cursor, because checks 8 and 10 skip it (FR-061).
  const cursor = isColdStartKind(request.kind) ? null : (request.cursor?.seq ?? null);
  const advanced =
    cursor !== null && (before.lastDeclaredCursor === null || cursor > before.lastDeclaredCursor);
  const accepting: DeviceRecord = {
    ...before,
    lastCounter: request.nonce.counter,
    lastRequestDigest: sha256(canonicalRequest(request)),
    lastDeclaredCursor: cursor ?? before.lastDeclaredCursor,
    cursorAdvancedAt: advanced ? ctx.nowMs : before.cursorAdvancedAt,
    report: request.report,
    lastContactAt: ctx.nowMs,
    reconcileOpen: request.kind === "pull" ? false : before.reconcileOpen,
  };
  const built =
    issued === null
      ? accepting
      : begunDevice(before, issued, request as ColdStartBeginRequest, ctx);
  // A flag whose condition this request ended clears in the same commit (FR-106).
  const head = facts.vault?.head ?? (0n as Seq);
  const device: DeviceRecord = {
    ...built,
    flags: flagsAfterAcceptance(built, head, floor, ctx.nowMs),
  };
  const opening = facts.vault === null ? unopenedVault(vaultId) : null;
  const vault = facts.vault ?? (opening as Vault);
  const transaction: CommitTransaction = {
    vault: vaultId,
    expect: { head: vault.head, files: [] },
    device,
    ...(issued === null ? {} : { lineages: issuedRecords(issued), coldStart: issued.coldStart }),
    ...(opening === null
      ? {}
      : {
          vaultUpdate: {
            nextSeq: opening.nextSeq,
            head: opening.head,
            headCheck: opening.headCheck,
            entryCount: opening.entryCount,
          },
          position: genesisPosition(vaultId),
        }),
  };
  const accepted: Accepted = { request, facts, floor, vault, device, issued };
  return {
    job: { ...job, state: { stage: "accepting", auth, accepted } },
    plan: [{ kind: "commit", transaction }],
  };
}

function afterAcceptance(
  job: SequencedJob,
  auth: AuthView,
  accepted: Accepted,
  receipt: unknown,
  ctx: StepContext,
): Advance<SequencedJob> {
  const vaultId = job.request.vault as VaultId;
  const deviceId = accepted.device.deviceId;
  if (receipt === "precondition-failed" || receipt === "content-gone") {
    const attempts = job.attempts + 1;
    if (attempts < MAX_ACCEPT_ATTEMPTS) {
      // FR-124: read the facts again and decide again.
      const query = factsQuery(job.request, deviceId, job.extraLineages) as RequestFactsQuery;
      return {
        job: { ...job, attempts, state: { stage: "reading-facts", auth } },
        plan: [{ kind: "read-request-facts", query }],
      };
    }
    const to = addresseeOf(job.request, deviceId, ctx.config.versions.supportedVersions());
    const base = stamp(ctx.config.cryptoPort, to, accepted.facts.meta.currentEpoch, true);
    return finished([
      alertEffect({ kind: "commit-recheck-exhausted", vault: vaultId, operationId: null }),
      sendEffect(job.request.connection, rejection(base, "sync-unavailable", RECHECK_EXHAUSTED)),
    ]);
  }
  // Anything but a receipt is not a commit result this job can trust (rule M7).
  if (typeof receipt !== "object" || receipt === null) return { job, plan: [] };
  const port: CryptoPort = ctx.config.cryptoPort;
  const supported = ctx.config.versions.supportedVersions();
  const to = addresseeOf(job.request, deviceId, supported);
  const audience = { vault: vaultId, device: deviceId };
  const epoch = accepted.facts.meta.currentEpoch;
  const touched = { vault: vaultId, device: deviceId };
  const { request } = accepted;
  switch (request.kind) {
    case "report": {
      const response: ReportResponse = {
        ...stamp(port, to, epoch, true),
        kind: "report-accepted",
        seen: position(port, audience, epoch, {
          seq: accepted.vault.head,
          check: accepted.vault.headCheck,
        }),
      };
      return finished([sendEffect(job.request.connection, response)], { touched });
    }
    case "pull": {
      const next = startPull(
        { to, audience, epoch, floor: accepted.floor },
        request as PullRequest,
      );
      return { ...wrap(job, next, (pull) => ({ stage: "pulling", pull })), touched };
    }
    case "push":
    case "offer": {
      const session: Session = {
        to,
        audience,
        epoch,
        meta: accepted.facts.meta,
        vault: accepted.vault,
        device: accepted.device,
      };
      if (request.kind === "push") {
        // Content inside the push is kept first, after the push passed every check (Table R).
        const { operations } = request as PushRequest;
        const from = { device: deviceId, epoch };
        const commands = inlineCommands(request as PushRequest, vaultId, from, ctx);
        const [first] = commands;
        if (first !== undefined) {
          return {
            job: { ...job, state: { stage: "storing", session, operations, commands, index: 0 } },
            plan: [{ kind: "store-content", command: first }],
            touched,
          };
        }
      }
      // Offers take the push's steps and are answered with one `OfferResponse` (FR-069).
      const next =
        request.kind === "offer"
          ? startOffers(session, request as OfferRequest, ctx)
          : startPush(session, (request as PushRequest).operations, ctx);
      return { ...wrap(job, next, (push) => ({ stage: "pushing", push })), touched };
    }
    case "cold-start-begin": {
      // Commit, then bind-lineage, then send (machine-interface section 4.4).
      const issued = accepted.issued as IssuedLineage;
      return finished(begunPlan(to, audience, epoch, issued, ctx), { touched });
    }
    case "manifest": {
      const next = startManifest({ to, audience, epoch }, request as ManifestRequest, ctx);
      return { ...wrap(job, next, (manifest) => ({ stage: "manifest", manifest })), touched };
    }
    case "confirm-held": {
      // Answered only after each named hash's pin commit returns (FR-069, FR-138).
      const query = factsQuery(job.request, deviceId, job.extraLineages) as RequestFactsQuery;
      const head = { seq: accepted.vault.head, check: accepted.vault.headCheck };
      const next = startHeldConfirmation(
        { to, audience, epoch, query },
        request as ConfirmHeldRequest,
        head,
        ctx,
      );
      return { ...wrap(job, next, (held) => ({ stage: "confirming", held })), touched };
    }
    default:
      return finished([]);
  }
}

type BeginStep =
  | { readonly kind: "advance"; readonly advance: Advance<SequencedJob> }
  | { readonly kind: "issue"; readonly issued: IssuedLineage };

/**
 * A cold-start begin, once Table R accepts it (machine-interface section 4.4, FR-062). A repeat of
 * a known cold-start ID is answered from its record. Otherwise the device's previous lineage
 * record is read if the facts lack it, and the new lineage is decided for the acceptance commit.
 */
function beginStep(
  job: SequencedJob,
  auth: AuthView,
  verdict: AcceptedVerdict,
  facts: RequestFacts,
  before: DeviceRecord,
  request: ColdStartBeginRequest,
  ctx: StepContext,
): BeginStep {
  const vault = job.request.vault as VaultId;
  const epoch = facts.meta.currentEpoch;
  if (verdict.coldStartRepeat !== null) {
    const to = addresseeOf(job.request, verdict.device, ctx.config.versions.supportedVersions());
    const audience = { vault, device: verdict.device };
    const plan = repeatPlan(to, audience, epoch, verdict.coldStartRepeat, ctx);
    return { kind: "advance", advance: finished(plan) };
  }
  const beginFacts = {
    device: verdict.device,
    vault,
    epoch,
    before,
    lineageRecords: facts.lineageRecords,
    namesNoLineage: verdict.namesNoLineage,
  };
  const missing = lineageToRead(beginFacts);
  const extra = job.extraLineages ?? [];
  if (missing !== null && !extra.includes(missing)) {
    const extraLineages = [...extra, missing];
    const query = factsQuery(job.request, verdict.device, extraLineages) as RequestFactsQuery;
    return {
      kind: "advance",
      advance: {
        job: { ...job, extraLineages, state: { stage: "reading-facts", auth } },
        plan: [{ kind: "read-request-facts", query }],
      },
    };
  }
  return { kind: "issue", issued: issueLineage(request, beginFacts, ctx) };
}
