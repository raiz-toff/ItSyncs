/**
 * The synthetic version 0 of the protocol (wire-protocol section 2, research R-15, defect D2).
 *
 * No previous protocol version has shipped, yet the N-1 scenarios (SP-174, SP-177 to SP-180) and
 * the `mixed-version` profile must run a device one version behind. This module is that previous
 * version. It is test code: no shipped package imports it, and the server's default registry never
 * holds it. Scenario worlds and the `mixed-version` profile register it explicitly.
 *
 * How version 0 differs from version 1, and nothing else:
 * - **No encryption-envelope field.** Version 0 predates FR-092, so its operations and reconcile
 *   offers carry no `envelope`, and its entries present none. Decoding a version 0 request gives
 *   each operation an empty envelope. An `envelope` a version 0 body does carry is an unknown
 *   field and is ignored (rule W4).
 * - **Entries in an older form.** A version 0 entry states its epoch once, names each revision by
 *   a bare `revisionId` and says `deleted: true` or `false` in place of `state`.
 * - **Printable ASCII paths only.** Version 0 cannot represent an entry whose revision or member
 *   names a path with any other character. While version 0 is supported, the server answers such
 *   an operation `not-representable` (FR-090).
 *
 * The module has both halves: the server's `VersionCodec`, and the device side the simulated
 * network uses to put a version 0 device's requests on the wire and read its responses back.
 */
import {
  createVersionRegistry,
  type Decoded,
  type DecodedRequest,
  decodeRequestV1,
  decodeResponse,
  encodePresentedEntry,
  encodeRequest,
  encodeResponse,
  type JournalEntry,
  type JournalEntryDraft,
  presentEntryV1,
  type Request,
  type Response,
  VERSION_1_CODEC,
  type VersionCodec,
  type VersionRegistry,
} from "@obsidockd/protocol";
import type { DeviceWire } from "../network.js";

export const VERSION_ZERO = 0;

type Wire = Record<string, unknown>;

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

function isRecord(value: unknown): value is Wire {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The lists of a request body whose items carry an envelope in version 1. */
const ENVELOPED_LISTS = ["operations", "offers"] as const;

function mapLists(body: Wire, item: (op: Wire) => Wire): Wire {
  const out: Wire = { ...body };
  for (const key of ENVELOPED_LISTS) {
    const list = body[key];
    if (Array.isArray(list)) out[key] = list.map((op) => (isRecord(op) ? item(op) : op));
  }
  return out;
}

// The server's half.

/** A version 0 body in version 1 form: an empty envelope on every operation and offer. */
function asVersionOne(body: Wire): Wire {
  return { ...mapLists(body, (op) => ({ ...op, envelope: null })), version: 1 };
}

/** Stage 2 at version 0. */
export function decodeRequestV0(raw: unknown): DecodedRequest {
  if (!isRecord(raw)) return { kind: "malformed", reason: "the body is not an object" };
  if (raw.version !== VERSION_ZERO) return { kind: "malformed", reason: "version 0 expected" };
  const decoded = decodeRequestV1(asVersionOne(raw));
  switch (decoded.kind) {
    case "request":
      return { kind: "request", request: { ...decoded.request, version: VERSION_ZERO } };
    case "cold-start-violation":
      return { ...decoded, envelope: { ...decoded.envelope, version: VERSION_ZERO } };
    default:
      return decoded;
  }
}

/** The version 0 form of an entry, as JSON ready for the wire. */
export function presentEntryV0(entry: JournalEntry): Wire {
  const v1 = encodePresentedEntry(presentEntryV1(entry)) as Wire;
  const { envelope: _envelope, revisions, members, ...rest } = v1;
  return {
    ...rest,
    epoch: entry.epoch,
    revisions: (revisions as Wire[]).map(({ revision, state, ...fields }) => ({
      ...fields,
      revisionId: (revision as Wire).revision,
      deleted: state === "deleted",
    })),
    members: (members as Wire[]).map(({ revision, ...fields }) => ({
      ...fields,
      revisionId: (revision as Wire).revision,
    })),
  };
}

/** Every path an entry names. */
function pathsOf(entry: JournalEntryDraft): string[] {
  return [
    ...entry.revisions.map((revision) => revision.path),
    ...entry.members.flatMap((member) => [member.fromPath, member.toPath]),
  ];
}

/** Version 0 represents what version 1 does, as long as every path is printable ASCII. */
export function canRepresentV0(entry: JournalEntryDraft): boolean {
  return (
    VERSION_1_CODEC.canRepresent(entry) &&
    pathsOf(entry).every((path) => PRINTABLE_ASCII.test(path))
  );
}

/** A response at version 0. A page's entries are already in version 0 form (`presentEntryV0`). */
export function encodeResponseV0(response: Response): unknown {
  if (response.kind !== "pull-page") return encodeResponse(response);
  const entries = response.entries as unknown[];
  const wire = encodeResponse({ ...response, entries: [] }) as Wire;
  return { ...wire, entries };
}

export const VERSION_ZERO_CODEC: VersionCodec = {
  version: VERSION_ZERO,
  decodeRequest: decodeRequestV0,
  encodeResponse: encodeResponseV0,
  presentEntry: presentEntryV0,
  canRepresent: canRepresentV0,
};

/** A server registry with version 0 as the previous version and version 1 as the current. */
export function versionZeroRegistry(): VersionRegistry {
  return createVersionRegistry([VERSION_ZERO_CODEC, VERSION_1_CODEC]);
}

// The device's half.

/** A request as a version 0 device sends it: no envelope on any operation or offer. */
export function encodeRequestV0(request: Request): unknown {
  const wire = encodeRequest(request) as Wire;
  return mapLists(wire, ({ envelope: _envelope, ...op }) => op);
}

/** A version 0 entry back in version 1 wire form, which the device's decoder reads. */
function entryAsVersionOne(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const { epoch, revisions, members, ...rest } = raw;
  const ref = (revisionId: unknown) => ({ revision: revisionId, epoch });
  return {
    ...rest,
    revisions: Array.isArray(revisions)
      ? revisions.map((revision) => {
          if (!isRecord(revision)) return revision;
          const { revisionId, deleted, ...fields } = revision;
          return { ...fields, revision: ref(revisionId), state: deleted ? "deleted" : "live" };
        })
      : revisions,
    members: Array.isArray(members)
      ? members.map((member) => {
          if (!isRecord(member)) return member;
          const { revisionId, ...fields } = member;
          return { ...fields, revision: ref(revisionId) };
        })
      : members,
    envelope: null,
  };
}

/** A response a version 0 device received. */
export function decodeResponseV0(raw: unknown): Decoded<Response> {
  if (!isRecord(raw) || raw.kind !== "pull-page" || !Array.isArray(raw.entries)) {
    return decodeResponse(raw);
  }
  return decodeResponse({ ...raw, entries: raw.entries.map(entryAsVersionOne) });
}

export const VERSION_ZERO_WIRE: DeviceWire = {
  version: VERSION_ZERO,
  encodeRequest: encodeRequestV0,
  decodeResponse: decodeResponseV0,
};
