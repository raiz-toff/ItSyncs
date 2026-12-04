/**
 * Transfers (FR-051, FR-095 to FR-101). Each runs in its own lane beside the write lane, because
 * chunk transfers decide nothing (FR-124).
 *
 * A transfer passes checks 1 to 6 of Table R (FR-095). A rejection that must record a hold is
 * handed to the write lane, since only the write lane commits. Other transfer rejections record
 * nothing for the device: FR-015 permits recording, and the transfer lane cannot commit.
 *
 * During a cold-start reconcile a transfer carries its cold-start ID in place of a matching epoch
 * (FR-095). The facts read for it include the device's `ColdStartRecord` for that ID, and the ID
 * is valid only when the record names this device and the request's lineage, and that lineage is
 * the device's current lineage. A valid ID skips checks 4b and 5, so the device's earlier epoch
 * neither suspects a restore nor fails the epoch check. Any other ID is evaluated as if the request
 * carried none. Table R decides all of this (`coldStartTransfer`), and every answer carries the
 * current epoch, as it would for any other transfer.
 *
 * Uploads: `upload-status` opens or reads a session, and `upload-chunk` stores one chunk. The
 * machine checks each chunk's hash itself before answering, and the store checks it again and
 * checks the assembled content before it reports `complete` (FR-097). A session belongs to one
 * vault, device, content hash and epoch (FR-098): the open command names all four, the epoch being
 * the current one Table R just checked, and a session the store reports for anything else is never
 * used. The store keeps a session valid for at least 7 days after its last chunk and reports it
 * `expired` after that; the device then opens a new one with its edit still queued (FR-099). An
 * upload is skipped (`complete` with no session) only for content this vault holds (FR-100), and
 * an operation naming content held only by another vault stays `content-missing`.
 *
 * Downloads read retained content by hash, by revision, or as a file's current revision, from any
 * offset (FR-051, FR-101). Content the vault does not hold, and a revision or file it does not
 * know, is answered with `download-not-held`. That answer names no hash and carries no bytes, so
 * a device counts it as a failed attempt (FR-049) and can never take it for the empty content
 * (FR-053, FR-136). A deleted current revision is still answered as a `download` naming that
 * revision, because a device needs no content to apply a delete.
 */
import {
  type ContentHash,
  type DownloadNotHeldResponse,
  type DownloadRequest,
  type DownloadResponse,
  type EpochId,
  type FileId,
  isContentHash,
  type RevisionId,
  type Seq,
  sha256ContentHash,
  type TransferRequest,
  toByteSize,
  type UploadChunkResponse,
  type UploadStatusResponse,
  type VaultId,
} from "@obsidockd/protocol";
import { base64Decode, base64Encode } from "./base64.js";
import { answerCapabilities } from "./capabilities.js";
import { type AuthView, evaluateChecks, type Rejected } from "./checks/table-r.js";
import { chunkSizeOf, downloadManyOf } from "./config.js";
import type { PlannedServerEffect } from "./effects.js";
import type { Audience } from "./journal/positions.js";
import {
  type Addressee,
  type Advance,
  finished,
  rejection,
  type StepContext,
  sendEffect,
  stamp,
} from "./pipeline.js";
import type {
  ChunkResult,
  File,
  OpFacts,
  OpFactsQuery,
  RequestFacts,
  RequestFactsQuery,
  Revision,
  UploadSession,
  UploadStatus,
} from "./ports/index.js";
import {
  addresseeOf,
  authView,
  decodeStage2,
  factsQuery,
  heldAnswer,
  isRequestFacts,
  type ReadRequest,
  rejectionPlan,
} from "./request-pipeline.js";

interface Session {
  readonly to: Addressee;
  readonly audience: Audience;
  readonly epoch: EpochId;
}

type Stage =
  | { readonly stage: "authenticating" }
  | { readonly stage: "reading-facts"; readonly auth: AuthView }
  | {
      readonly stage: "uploading";
      readonly session: Session;
      readonly hash: ContentHash;
      readonly verified: boolean;
    }
  | {
      readonly stage: "download-source";
      readonly session: Session;
      readonly request: DownloadRequest;
      readonly current: File | null;
    }
  | {
      readonly stage: "download-size";
      readonly session: Session;
      readonly request: DownloadRequest;
      readonly hash: ContentHash;
      readonly current: { readonly file: File; readonly revision: Revision } | null;
    }
  | {
      readonly stage: "download-bytes";
      readonly session: Session;
      readonly request: DownloadRequest;
      readonly hash: ContentHash;
      readonly totalSize: number;
      readonly current: { readonly file: File; readonly revision: Revision } | null;
      /** Further contents the answer will carry, each whole (`DownloadRequest.more`). */
      readonly more?: readonly { readonly hash: ContentHash; readonly size: number }[];
    }
  | {
      /** The named content is read. The further contents are read one `read-content` at a time. */
      readonly stage: "download-more";
      readonly answer: Extract<Stage, { stage: "download-bytes" }>;
      readonly bytes: Uint8Array;
      readonly more: readonly { readonly hash: ContentHash; readonly size: number }[];
      readonly index: number;
      readonly read: readonly { readonly hash: ContentHash; readonly bytes: string }[];
    }
  | { readonly stage: "answering" };

export interface TransferJob {
  readonly request: ReadRequest;
  readonly state: Stage;
}

/** A rejection the write lane must finish, because it records a hold (FR-080). */
export interface Handoff {
  readonly plan: readonly PlannedServerEffect[];
  readonly hold: "restore-suspected";
}

export interface TransferAdvance extends Advance<TransferJob> {
  readonly handoff?: Handoff;
}

export function beginTransfer(request: ReadRequest, ctx: StepContext): TransferAdvance {
  const job: TransferJob = { request, state: { stage: "authenticating" } };
  const kind = request.stage1.kind.kind === "value" ? request.stage1.kind.value : null;
  if (kind === "capabilities") return finished([answerCapabilities(request, ctx)]);
  if (request.token === null || request.vault === null) return answerInvalid(job, ctx);
  return { job, plan: [{ kind: "authenticate", token: request.token, vault: request.vault }] };
}

function answerInvalid(job: TransferJob, ctx: StepContext): TransferAdvance {
  if (ctx.held !== null) return finished([heldAnswer(job.request, { kind: "invalid" }, ctx)]);
  const verdict = check(job.request, { kind: "invalid" }, null, 0n as Seq, ctx) as Rejected;
  return finished(rejectionPlan(job.request, verdict, null, ctx, false));
}

function check(
  request: ReadRequest,
  auth: AuthView,
  facts: RequestFacts | null,
  floor: Seq,
  ctx: StepContext,
) {
  return evaluateChecks({
    request: {
      sequenced: false,
      stage1: request.stage1,
      decoded: decodeStage2(request, ctx),
      digest: null,
    },
    auth,
    facts,
    floor,
    supportedVersions: ctx.config.versions.supportedVersions(),
    cryptoPort: ctx.config.cryptoPort,
  });
}

export function advanceTransfer(
  job: TransferJob,
  effect: string,
  value: unknown,
  ctx: StepContext,
): TransferAdvance {
  const state = job.state;
  switch (state.stage) {
    case "authenticating": {
      const auth = authView(value);
      if (ctx.held !== null) return finished([heldAnswer(job.request, auth, ctx)]);
      if (auth.kind !== "valid") return answerInvalid(job, ctx);
      const query = factsQuery(job.request, auth.device) as RequestFactsQuery;
      return {
        job: { ...job, state: { stage: "reading-facts", auth } },
        plan: [{ kind: "read-request-facts", query }],
      };
    }
    case "reading-facts":
      if (effect !== "read-request-facts" || !isRequestFacts(value)) return { job, plan: [] };
      return afterTransferFacts(job, state.auth, value.facts, value.floor, ctx);
    case "uploading":
      return answerUpload(job, state, effect, value, ctx);
    case "download-source":
      return afterSource(job, state.session, state.request, state.current, value, ctx);
    case "download-size":
      return afterSize(job, state, value, ctx);
    case "download-bytes": {
      const first = state.more?.[0];
      if (first === undefined || !(value instanceof Uint8Array)) {
        return answerDownload(
          state.session,
          state.request,
          state.hash,
          state.totalSize,
          state.current,
          value,
          ctx,
        );
      }
      const { more = [] } = state;
      return {
        job: {
          ...job,
          state: { stage: "download-more", answer: state, bytes: value, more, index: 0, read: [] },
        },
        plan: [wholeContent(state.session.audience.vault, first)],
      };
    }
    case "download-more": {
      const asked = state.more[state.index];
      // Bytes of another length are not that content: it is left out, and the device asks alone.
      const whole =
        asked !== undefined && value instanceof Uint8Array && value.length === asked.size;
      const read = whole
        ? [...state.read, { hash: asked.hash, bytes: base64Encode(value) }]
        : state.read;
      const next = state.more[state.index + 1];
      if (next !== undefined) {
        return {
          job: { ...job, state: { ...state, index: state.index + 1, read } },
          plan: [wholeContent(state.answer.session.audience.vault, next)],
        };
      }
      const { session, request, hash, totalSize, current } = state.answer;
      return answerDownload(session, request, hash, totalSize, current, state.bytes, ctx, read);
    }
    case "answering":
      return finished([]);
    default:
      return state satisfies never;
  }
}

/** Table R's verdict once the facts are read: answer the rejection, or start the transfer. */
function afterTransferFacts(
  job: TransferJob,
  auth: AuthView,
  facts: RequestFacts,
  floor: Seq,
  ctx: StepContext,
): TransferAdvance {
  const verdict = check(job.request, auth, facts, floor, ctx);
  if (verdict.kind === "rejected") {
    const plan = rejectionPlan(job.request, verdict, facts, ctx, verdict.hold !== null);
    if (verdict.hold !== null) {
      return { job: null, plan: [], handoff: { plan, hold: "restore-suspected" } };
    }
    return finished(plan);
  }
  const decoded = decodeStage2(job.request, ctx);
  const request = (decoded?.kind === "request" ? decoded.request : null) as TransferRequest;
  const vault = job.request.vault as VaultId;
  const to = addresseeOf(job.request, verdict.device, ctx.config.versions.supportedVersions());
  const session: Session = {
    to,
    audience: { vault, device: verdict.device },
    epoch: facts.meta.currentEpoch,
  };
  const invalid = (reason: string): TransferAdvance =>
    finished([
      sendEffect(
        job.request.connection,
        rejection(
          stamp(ctx.config.cryptoPort, to, session.epoch, true),
          "envelope-unsupported",
          reason,
        ),
      ),
    ]);
  switch (request.kind) {
    case "upload-status": {
      if (request.chunkSize < 1) return invalid("the chunk size must be positive");
      return {
        job: {
          ...job,
          state: { stage: "uploading", session, hash: request.hash, verified: true },
        },
        plan: [
          {
            kind: "open-upload",
            command: {
              vault,
              device: verdict.device,
              epoch: session.epoch,
              hash: request.hash,
              size: toByteSize(request.size),
              chunkSize: toByteSize(request.chunkSize),
            },
          },
        ],
      };
    }
    case "upload-chunk": {
      const bytes = base64Decode(request.bytes);
      if (bytes === null) return invalid("the chunk bytes are not base64");
      // FR-097: the server checks every chunk against its hash before it counts as received.
      const verified = sha256ContentHash(bytes) === request.chunkHash;
      return {
        job: { ...job, state: { stage: "uploading", session, hash: request.hash, verified } },
        plan: [
          {
            kind: "put-chunk",
            command: {
              vault,
              device: verdict.device,
              epoch: session.epoch,
              hash: request.hash,
              index: request.index as never,
              chunkHash: request.chunkHash,
              bytes,
            },
          },
        ],
      };
    }
    case "download":
      return startDownload(job, session, request, ctx);
    default:
      return request satisfies never;
  }
}

function isUploadStatus(value: unknown): value is UploadStatus {
  const status = value as Partial<UploadStatus> | null;
  return (
    typeof status === "object" &&
    status !== null &&
    Array.isArray(status.receivedChunks) &&
    typeof status.state === "string"
  );
}

function isChunkResult(value: unknown): value is ChunkResult {
  const result = value as Partial<ChunkResult> | null;
  return (
    typeof result === "object" &&
    result !== null &&
    typeof result.accepted === "boolean" &&
    Array.isArray(result.receivedChunks) &&
    typeof result.state === "string"
  );
}

/**
 * FR-098: a session belongs to one vault, device, content hash and epoch. The store keys sessions
 * by all four, and a session it reports for anything else is never used, so none of its chunks is
 * reported to this device.
 */
function belongs(session: UploadSession, owner: Session, hash: ContentHash): boolean {
  return (
    session.vaultId === owner.audience.vault &&
    session.deviceId === owner.audience.device &&
    session.contentHash === hash &&
    session.epoch === owner.epoch
  );
}

function answerUpload(
  job: TransferJob,
  state: Extract<Stage, { stage: "uploading" }>,
  effect: string,
  value: unknown,
  ctx: StepContext,
): TransferAdvance {
  const { session, verified } = state;
  const base = stamp(ctx.config.cryptoPort, session.to, session.epoch, true);
  if (effect === "open-upload" && isUploadStatus(value)) {
    // A `complete` status with no session is content the vault already holds (FR-100). An open
    // status naming another owner's session reports nothing received, so the device sends it all.
    const foreign =
      value.state === "open" &&
      value.session !== null &&
      !belongs(value.session, session, state.hash);
    const response: UploadStatusResponse = {
      ...base,
      kind: "upload-status",
      state: value.state,
      receivedChunks: foreign ? [] : [...value.receivedChunks],
    };
    return finished([sendEffect(job.request.connection, response)]);
  }
  if (effect === "put-chunk" && isChunkResult(value)) {
    const response: UploadChunkResponse = {
      ...base,
      kind: "upload-chunk",
      // A chunk whose hash the machine could not verify never counts as accepted.
      accepted: value.accepted && verified,
      state: value.state,
      receivedChunks: [...value.receivedChunks],
    };
    return finished([sendEffect(job.request.connection, response)]);
  }
  return { job, plan: [] };
}

// Downloads.

function query(vault: VaultId, overrides: Partial<OpFactsQuery>): OpFactsQuery {
  return {
    vault,
    operationId: "AAAAAAAAAAAAAAAAAAAAAA" as OpFactsQuery["operationId"],
    file: null,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
    ...overrides,
  };
}

function read(vault: VaultId, overrides: Partial<OpFactsQuery>): PlannedServerEffect {
  return { kind: "read-op-facts", query: query(vault, overrides) };
}

/** One `read-content` for a whole content. */
function wholeContent(
  vault: VaultId,
  content: { readonly hash: ContentHash; readonly size: number },
): PlannedServerEffect {
  return {
    kind: "read-content",
    range: {
      vault,
      hash: content.hash,
      offset: toByteSize(0),
      length: toByteSize(content.size),
    },
  };
}

/**
 * The further contents a download asks for (`DownloadRequest.more`), as far as this server answers
 * many at once: well-formed hashes, each once, other than the one the request names, and no more
 * than the limit. Empty on a server that answers one content at a time.
 */
function moreAsked(request: DownloadRequest, named: ContentHash, ctx: StepContext): ContentHash[] {
  const limits = downloadManyOf(ctx.config);
  const { more } = request;
  if (limits === null || !Array.isArray(more)) return [];
  const out: ContentHash[] = [];
  for (const hash of more) {
    if (out.length >= limits.maxContents) break;
    if (!isContentHash(hash) || hash === named || out.includes(hash)) continue;
    out.push(hash);
  }
  return out;
}

/**
 * Of the further contents asked for, those the vault holds and the answer has room for: each whole,
 * no larger than one slice of a download, and all of them inside the limit of bytes.
 */
function moreHeld(
  request: DownloadRequest,
  named: ContentHash,
  facts: OpFacts,
  ctx: StepContext,
): { hash: ContentHash; size: number }[] {
  const limits = downloadManyOf(ctx.config);
  if (limits === null) return [];
  const out: { hash: ContentHash; size: number }[] = [];
  let total = 0;
  for (const hash of moreAsked(request, named, ctx)) {
    const held = facts.heldSizes?.find((entry) => entry.hash === hash);
    if (held === undefined || held.size > chunkSizeOf(ctx.config)) continue;
    if (total + held.size > limits.maxBytes) continue;
    total += held.size;
    out.push({ hash, size: held.size });
  }
  return out;
}

function startDownload(
  job: TransferJob,
  session: Session,
  request: DownloadRequest,
  ctx: StepContext,
): TransferAdvance {
  const vault = session.audience.vault;
  const source = request.source;
  if ("hash" in source) {
    if (!isContentHash(source.hash)) return answerNotHeld(session, ctx);
    return {
      job: {
        ...job,
        state: { stage: "download-size", session, request, hash: source.hash, current: null },
      },
      plan: [read(vault, { hashes: [source.hash, ...moreAsked(request, source.hash, ctx)] })],
    };
  }
  if ("file" in source) {
    return {
      job: { ...job, state: { stage: "download-source", session, request, current: null } },
      plan: [read(vault, { file: source.file as FileId })],
    };
  }
  return {
    job: { ...job, state: { stage: "download-source", session, request, current: null } },
    plan: [read(vault, { revisions: [source.revision.revision as RevisionId] })],
  };
}

function factsOf(value: unknown): OpFacts | null {
  const facts = (value as { facts?: OpFacts } | null)?.facts;
  return typeof facts === "object" && facts !== null && Array.isArray(facts.revisions)
    ? facts
    : null;
}

/** Resolves a file or revision source to the content hash it names. */
function afterSource(
  job: TransferJob,
  session: Session,
  request: DownloadRequest,
  current: File | null,
  value: unknown,
  ctx: StepContext,
): TransferAdvance {
  const facts = factsOf(value);
  if (facts === null) return { job, plan: [] };
  const vault = session.audience.vault;
  const source = request.source;
  if ("file" in source && current === null) {
    const file = facts.file;
    if (file === null) return answerNotHeld(session, ctx);
    return {
      job: { ...job, state: { stage: "download-source", session, request, current: file } },
      plan: [read(vault, { revisions: [file.latestRevision] })],
    };
  }
  const revision = facts.revisions[0] ?? null;
  if (revision === null) return answerNotHeld(session, ctx);
  const currentOf = current === null ? null : { file: current, revision };
  return {
    job: {
      ...job,
      state: {
        stage: "download-size",
        session,
        request,
        hash: revision.contentHash,
        current: currentOf,
      },
    },
    plan: [
      read(vault, {
        hashes: [revision.contentHash, ...moreAsked(request, revision.contentHash, ctx)],
      }),
    ],
  };
}

function afterSize(
  job: TransferJob,
  state: Extract<Stage, { stage: "download-size" }>,
  value: unknown,
  ctx: StepContext,
): TransferAdvance {
  const facts = factsOf(value);
  if (facts === null) return { job, plan: [] };
  const held = facts.heldSizes?.find((entry) => entry.hash === state.hash);
  if (held === undefined) {
    // A deleted current revision needs no content: the device still learns of the delete.
    if (state.current !== null && state.current.file.state === "deleted") {
      return answerDownload(
        state.session,
        state.request,
        state.hash,
        0,
        state.current,
        new Uint8Array(0),
        ctx,
      );
    }
    return answerNotHeld(state.session, ctx);
  }
  const totalSize = held.size;
  const offset = Math.min(state.request.offset, totalSize);
  const length = Math.min(state.request.length, chunkSizeOf(ctx.config), totalSize - offset);
  if (length <= 0) {
    return answerDownload(
      state.session,
      state.request,
      state.hash,
      totalSize,
      state.current,
      new Uint8Array(0),
      ctx,
    );
  }
  return {
    job: {
      ...job,
      state: {
        stage: "download-bytes",
        session: state.session,
        request: state.request,
        hash: state.hash,
        totalSize,
        current: state.current,
        more: moreHeld(state.request, state.hash, facts, ctx),
      },
    },
    plan: [
      {
        kind: "read-content",
        range: {
          vault: state.session.audience.vault,
          hash: state.hash,
          offset: toByteSize(offset),
          length: toByteSize(length),
        },
      },
    ],
  };
}

/**
 * The vault does not hold what the download names (FR-049). The answer names no hash and carries
 * no bytes, so it can never pass for content, least of all for the empty content (FR-053).
 */
function answerNotHeld(session: Session, ctx: StepContext): TransferAdvance {
  const response: DownloadNotHeldResponse = {
    ...stamp(ctx.config.cryptoPort, session.to, session.epoch, true),
    kind: "download-not-held",
  };
  return finished([sendEffect(session.to.connection, response)]);
}

function answerDownload(
  session: Session,
  request: DownloadRequest,
  hash: ContentHash,
  totalSize: number,
  current: { readonly file: File; readonly revision: Revision } | null,
  value: unknown,
  ctx: StepContext,
  more: readonly { readonly hash: ContentHash; readonly bytes: string }[] = [],
): TransferAdvance {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(0);
  const response: DownloadResponse = {
    ...stamp(ctx.config.cryptoPort, session.to, session.epoch, true),
    kind: "download",
    hash,
    offset: Math.min(request.offset, totalSize),
    totalSize,
    bytes: base64Encode(bytes),
    ...(current === null
      ? {}
      : {
          current: {
            revision: { revision: current.revision.revisionId, epoch: session.epoch },
            path: current.file.path,
            state: current.file.state,
          },
        }),
    ...(more.length === 0 ? {} : { more: [...more] }),
  };
  return finished([sendEffect(session.to.connection, response)]);
}
