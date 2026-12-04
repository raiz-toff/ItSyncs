/**
 * Protocol version handling on the server (wire-protocol section 2, FR-086 to FR-091).
 *
 * The server serves each request at the version the request states, through the codec its
 * `VersionRegistry` holds for that version, and every response states the version it was served
 * at. A request at any other version is rejected with `version-unsupported`, naming the supported
 * versions (Table R check 1). The journal and the operation records stay version-neutral: only
 * decoding a request and presenting an entry depend on the version.
 */
import {
  type DecodedRequest,
  type JournalEntry,
  type JournalEntryDraft,
  PROTOCOL_VERSION_CURRENT,
  type PresentedEntry,
  type VersionCodec,
  type VersionRegistry,
} from "@obsidockd/protocol";

/** The version a request is served at, or null when the registry does not support it (check 1). */
export function servedVersion(registry: VersionRegistry, requested: number | null): number | null {
  if (requested === null) return null;
  return registry.supportedVersions().includes(requested) ? requested : null;
}

/**
 * The version a response states (FR-086): the request's version when it is supported, else the
 * current version, so a `version-unsupported` rejection is readable by a current device.
 */
export function responseVersion(supported: readonly number[], requested: number | null): number {
  return requested !== null && supported.includes(requested) ? requested : PROTOCOL_VERSION_CURRENT;
}

/** What a `version-unsupported` rejection names: every supported version, lowest first (FR-088). */
export function supportedVersionsOf(registry: VersionRegistry): readonly number[] {
  return registry.supportedVersions();
}

/** The codec a supported version is served with, or null for any other version. */
export function codecAt(registry: VersionRegistry, requested: number | null): VersionCodec | null {
  const version = servedVersion(registry, requested);
  return version === null ? null : registry.codec(version);
}

/**
 * Stage 2 of a request, decoded with the codec of the version it states. Null when no codec serves
 * that version: check 1 then rejects it before stage 2 matters.
 */
export function decodeAtVersion(
  registry: VersionRegistry,
  requested: number | null,
  body: unknown,
): DecodedRequest | null {
  return codecAt(registry, requested)?.decodeRequest(body) ?? null;
}

/**
 * A journal entry in the form of the version that asked for it (FR-089). Every supported version
 * has a codec, so the fallback, the current form, is reached only by a version check 1 refused.
 */
export function presentAtVersion(
  registry: VersionRegistry,
  version: number,
  entry: JournalEntry,
): PresentedEntry {
  const codec = codecAt(registry, version) ?? registry.codec(PROTOCOL_VERSION_CURRENT);
  return (codec?.presentEntry(entry) ?? entry) as PresentedEntry;
}

/**
 * The supported versions that cannot represent an entry, lowest first. While any version is
 * supported every entry must be representable at it, so a non-empty answer means the operation is
 * answered `not-representable` and adds no entry (FR-090).
 */
export function unrepresentableVersions(
  registry: VersionRegistry,
  entry: JournalEntryDraft,
): readonly number[] {
  return registry
    .supportedVersions()
    .filter((version) => registry.codec(version)?.canRepresent(entry) === false);
}

/** True when every supported version can represent the entry (FR-090). */
export function representableAtEvery(registry: VersionRegistry, entry: JournalEntryDraft): boolean {
  return unrepresentableVersions(registry, entry).length === 0;
}
