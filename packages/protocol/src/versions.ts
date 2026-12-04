/** Protocol versions (wire-protocol section 2, FR-086 to FR-091). */
import { type DecodedRequest, decodeRequestV1 } from "./codec/decode.js";
import { encodeResponse } from "./codec/encode.js";
import { JOURNAL_ENTRY_KINDS, type JournalEntry, type JournalEntryDraft } from "./entries.js";
import type { Response } from "./messages/all.js";
import type { PresentedEntry } from "./messages/responses.js";

export const PROTOCOL_VERSION_CURRENT = 1;
/** None exists at first release. */
export const PROTOCOL_VERSION_PREVIOUS: number | null = null;

export interface VersionCodec {
  readonly version: number;
  decodeRequest(raw: unknown): DecodedRequest;
  encodeResponse(response: Response): unknown;
  /** The entry in the form of this version. */
  presentEntry(entry: JournalEntry): unknown;
  /** False when this version cannot represent the entry, which the server answers `not-representable`. */
  canRepresent(entry: JournalEntryDraft): boolean;
}

/** The supported versions and their codecs. Both cores take it at construction. */
export interface VersionRegistry {
  /** The supported versions, lowest first. A `version-unsupported` rejection names them (FR-088). */
  supportedVersions(): readonly number[];
  /** The codec for a supported version, or null. */
  codec(version: number): VersionCodec | null;
}

/**
 * Builds a registry. Throws `RangeError` for an empty list, a version that is not a non-negative
 * safe integer, or two codecs for one version, because those are set-up mistakes.
 */
export function createVersionRegistry(codecs: readonly VersionCodec[]): VersionRegistry {
  if (codecs.length === 0) throw new RangeError("a version registry needs at least one codec");
  const byVersion = new Map<number, VersionCodec>();
  for (const codec of codecs) {
    if (!Number.isSafeInteger(codec.version) || codec.version < 0) {
      throw new RangeError("a protocol version is a non-negative safe integer");
    }
    if (byVersion.has(codec.version)) {
      throw new RangeError(`two codecs for protocol version ${codec.version}`);
    }
    byVersion.set(codec.version, codec);
  }
  const versions = [...byVersion.keys()].sort((a, b) => a - b);
  return {
    supportedVersions: () => versions,
    codec: (version) => byVersion.get(version) ?? null,
  };
}

/** The version 1 form of an entry. Every revision reference takes the response's epoch (A3). */
export function presentEntryV1(entry: JournalEntry): PresentedEntry {
  return {
    kind: entry.kind,
    seq: entry.seq,
    file: entry.file,
    revisions: entry.revisions.map((revision) => ({
      file: revision.file,
      revision: { revision: revision.revisionId, epoch: entry.epoch },
      hash: revision.contentHash,
      size: revision.size,
      path: revision.path,
      state: revision.state,
      changes: [...revision.changes],
      role: revision.role,
    })),
    members: entry.members.map((member) => ({
      file: member.file,
      revision: { revision: member.revision, epoch: entry.epoch },
      fromPath: member.fromPath,
      toPath: member.toPath,
    })),
    holdId: entry.holdId,
    autoMerged: entry.autoMerged,
    envelope: null,
  };
}

/** The version 1 codec. Version 1 represents every entry kind, and none with a non-empty envelope. */
export const VERSION_1_CODEC: VersionCodec = {
  version: 1,
  decodeRequest: decodeRequestV1,
  encodeResponse,
  presentEntry: presentEntryV1,
  canRepresent: (entry) =>
    entry.envelope === null && (JOURNAL_ENTRY_KINDS as readonly string[]).includes(entry.kind),
};

/** The registry a server starts with: the current version, and the previous one when it exists. */
export function defaultVersionRegistry(): VersionRegistry {
  return createVersionRegistry([VERSION_1_CODEC]);
}
