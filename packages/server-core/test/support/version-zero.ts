/**
 * A small synthetic previous version for the server's own tests. The kernel's synthetic version 0
 * (`sim-kernel/src/testing/version-zero.ts`) is the full one; the server's packages cannot import
 * it, so this one copies only what these tests need: version 0 bodies carry no `envelope` on their
 * operations, an entry is presented with bare revision IDs and a `deleted` flag, and version 0
 * cannot represent a path with a character outside ASCII.
 */
import {
  createVersionRegistry,
  type DecodedRequest,
  decodeRequestV1,
  encodePresentedEntry,
  encodeResponse,
  type JournalEntry,
  type JournalEntryDraft,
  presentEntryV1,
  type Response,
  VERSION_1_CODEC,
  type VersionCodec,
  type VersionRegistry,
} from "@obsidockd/protocol";

const ASCII = /^[\x20-\x7e]*$/;

function withEnvelopes(raw: Record<string, unknown>): Record<string, unknown> {
  const list = (key: string) =>
    Array.isArray(raw[key])
      ? { [key]: (raw[key] as Record<string, unknown>[]).map((op) => ({ ...op, envelope: null })) }
      : {};
  return { ...raw, ...list("operations"), ...list("offers"), version: 1 };
}

function decodeZero(raw: unknown): DecodedRequest {
  const body = raw as Record<string, unknown> | null;
  if (typeof body !== "object" || body === null || body.version !== 0) {
    return { kind: "malformed", reason: "version 0 expected" };
  }
  const decoded = decodeRequestV1(withEnvelopes(body));
  if (decoded.kind === "request") {
    return { kind: "request", request: { ...decoded.request, version: 0 } } as DecodedRequest;
  }
  return decoded;
}

/** The version 0 form of an entry: bare revision IDs, the epoch once, a `deleted` flag. */
export function presentZero(entry: JournalEntry): unknown {
  const v1 = encodePresentedEntry(presentEntryV1(entry)) as Record<string, unknown>;
  const { envelope: _envelope, revisions, members, ...rest } = v1;
  return {
    ...rest,
    epoch: entry.epoch,
    revisions: (revisions as Record<string, unknown>[]).map(({ revision, state, ...r }) => ({
      ...r,
      revisionId: (revision as { revision: string }).revision,
      deleted: state === "deleted",
    })),
    members: (members as Record<string, unknown>[]).map(({ revision, ...m }) => ({
      ...m,
      revisionId: (revision as { revision: string }).revision,
    })),
  };
}

function canRepresentZero(entry: JournalEntryDraft): boolean {
  if (!VERSION_1_CODEC.canRepresent(entry)) return false;
  const paths = [
    ...entry.revisions.map((r) => r.path),
    ...entry.members.flatMap((m) => [m.fromPath, m.toPath]),
  ];
  return paths.every((path) => ASCII.test(path));
}

function encodeZero(response: Response): unknown {
  if (response.kind !== "pull-page") return encodeResponse(response);
  const entries = response.entries as unknown[];
  const wire = encodeResponse({ ...response, entries: [] }) as Record<string, unknown>;
  return { ...wire, entries };
}

export const TEST_VERSION_ZERO: VersionCodec = {
  version: 0,
  decodeRequest: decodeZero,
  encodeResponse: encodeZero,
  presentEntry: presentZero,
  canRepresent: canRepresentZero,
};

/** A registry with version 0 as the previous version and version 1 as the current one. */
export function zeroAndOne(): VersionRegistry {
  return createVersionRegistry([TEST_VERSION_ZERO, VERSION_1_CODEC]);
}
