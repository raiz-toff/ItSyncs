/**
 * What this device reads of its vault on the server beside the protocol (server-app's `/device/`
 * routes): the second copies, a file's versions, one version's text, and its own name. Every answer is
 * checked before it is used, and a problem is a word, never a guess.
 */
import type { RequestUrlLike } from "@obsidockd/plugin-host";
import type { DeviceRecord } from "./device-record.js";

export type ReadProblem =
  /** No answer: no connection, or no server at the address. */
  | "offline"
  /** The server answers, but has no such route: it is older than this plugin. */
  | "not-supported"
  | "not-authorized"
  | "device-suspended"
  | "server-paused"
  | "setup-first"
  | "rate-limited"
  | "unknown-file"
  | "unknown-version"
  | "refused";

export type Read<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly problem: ReadProblem };

export interface ServerSide {
  readonly file: string;
  readonly path: string;
  readonly revision: string;
  readonly hash: string | null;
  readonly size: number | null;
}

export interface ServerConflict {
  readonly copy: ServerSide;
  readonly original: ServerSide;
}

export interface ServerVersion {
  readonly revision: string;
  readonly kind: string | null;
  readonly origin: string;
  /** The name of the device the version came from, when the server tells it (specs/005, S25). */
  readonly deviceName: string | null;
  readonly atMs: number | null;
  readonly size: number;
  readonly path: string;
  readonly fromPath: string | null;
  readonly deleted: boolean;
  readonly contentKept: boolean;
  readonly current: boolean;
}

export interface ServerHistory {
  readonly file: string;
  readonly path: string;
  readonly deleted: boolean;
  readonly latest: string;
  readonly versions: readonly ServerVersion[];
  readonly next: string | null;
}

export interface ServerText {
  readonly revision: string;
  readonly file: string;
  readonly path: string;
  readonly hash: string;
  readonly size: number;
  readonly kind: "text" | "binary" | "too-large" | "not-kept";
  readonly text: string | null;
}

/** One live file of the vault on the server, as `/device/files` lists it. */
export interface ServerFile {
  readonly path: string;
  /** The content hash as the protocol names it (`sha256:` and 64 hex digits), or null. */
  readonly hash: string | null;
  readonly size: number;
}

/** The files of one page of `/device/files`, and at most this many pages (a million files). */
export const FILES_PAGE = 2_000;
const FILE_PAGES = 500;

/** At most this many pages of second copies are read at once. */
const CONFLICT_PAGES = 10;

const KNOWN: readonly ReadProblem[] = [
  "not-authorized",
  "device-suspended",
  "server-paused",
  "setup-first",
  "rate-limited",
  "unknown-file",
  "unknown-version",
];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const str = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function side(raw: unknown): ServerSide | null {
  if (!isRecord(raw)) return null;
  const { file, path, revision, hash, size } = raw;
  if (!str(file) || !str(path) || !str(revision)) return null;
  return {
    file,
    path,
    revision,
    hash: str(hash) ? hash : null,
    size: num(size) ? size : null,
  };
}

function version(raw: unknown): ServerVersion | null {
  if (!isRecord(raw)) return null;
  const { revision, kind, origin, atMs, size, path, fromPath, deleted, contentKept, current } = raw;
  const { deviceName } = raw;
  if (!str(revision) || !str(origin) || !num(size) || !str(path)) return null;
  return {
    revision,
    kind: str(kind) ? kind : null,
    origin,
    // At most what a device's name may be, so nothing else can stand in the list.
    deviceName:
      str(deviceName) && deviceName.trim() !== "" ? deviceName.trim().slice(0, 100) : null,
    atMs: num(atMs) ? atMs : null,
    size,
    path,
    fromPath: str(fromPath) ? fromPath : null,
    deleted: deleted === true,
    contentKept: contentKept === true,
    current: current === true,
  };
}

export class DeviceReads {
  readonly #request: RequestUrlLike;
  readonly #record: Pick<DeviceRecord, "address" | "token">;

  constructor(request: RequestUrlLike, record: Pick<DeviceRecord, "address" | "token">) {
    this.#request = request;
    this.#record = record;
  }

  async #ask(route: string, body: Record<string, unknown>): Promise<Read<Record<string, unknown>>> {
    let answer: { readonly status: number; readonly text: string };
    try {
      answer = await this.#request({
        url: `${this.#record.address.replace(/\/+$/, "")}/device/${route}`,
        method: "POST",
        contentType: "application/json",
        headers: { authorization: `Bearer ${this.#record.token}` },
        body: JSON.stringify(body),
        throw: false,
      });
    } catch {
      return { ok: false, problem: "offline" };
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(answer.text);
    } catch {
      parsed = null;
    }
    if (answer.status === 200 && isRecord(parsed)) return { ok: true, value: parsed };
    const error = isRecord(parsed) && str(parsed.error) ? parsed.error : "";
    if (answer.status === 401) return { ok: false, problem: "not-authorized" };
    if (answer.status === 404 && error === "no-such-route") {
      return { ok: false, problem: "not-supported" };
    }
    const known = KNOWN.find((each) => each === error);
    return { ok: false, problem: known ?? (isRecord(parsed) ? "refused" : "offline") };
  }

  /** Every second copy of the vault the server still has, with its original. */
  async conflicts(): Promise<Read<readonly ServerConflict[]>> {
    const out: ServerConflict[] = [];
    let after: string | null = null;
    for (let page = 0; page < CONFLICT_PAGES; page++) {
      const read = await this.#ask("conflicts", after === null ? {} : { after });
      if (!read.ok) return read;
      const rows = Array.isArray(read.value.conflicts) ? read.value.conflicts : [];
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const [copy, original] = [side(row.copy), side(row.original)];
        if (copy !== null && original !== null) out.push({ copy, original });
      }
      after = str(read.value.next) ? read.value.next : null;
      if (after === null) break;
    }
    return { ok: true, value: out };
  }

  /**
   * Every live file of the vault on the server: path, hash and size, and nothing of its content.
   * A server that has no such route answers `not-supported` (request R8 of specs/005).
   */
  async files(seen: (count: number) => void = () => {}): Promise<Read<readonly ServerFile[]>> {
    const out: ServerFile[] = [];
    let after: string | null = null;
    for (let page = 0; page < FILE_PAGES; page++) {
      const read = await this.#ask("files", {
        limit: FILES_PAGE,
        ...(after === null ? {} : { after }),
      });
      if (!read.ok) return read;
      if (!Array.isArray(read.value.files)) return { ok: false, problem: "refused" };
      for (const row of read.value.files) {
        if (!isRecord(row) || !str(row.path) || !num(row.size) || row.size < 0) continue;
        out.push({ path: row.path, hash: str(row.hash) ? row.hash : null, size: row.size });
      }
      seen(out.length);
      after = str(read.value.next) ? read.value.next : null;
      if (after === null) return { ok: true, value: out };
    }
    // A list that never ends is no list.
    return { ok: false, problem: "refused" };
  }

  async history(file: string, after: string | null): Promise<Read<ServerHistory>> {
    const read = await this.#ask("history", after === null ? { file } : { file, after });
    if (!read.ok) return read;
    const v = read.value;
    if (!str(v.file) || !str(v.path) || !str(v.latest)) return { ok: false, problem: "refused" };
    const versions = (Array.isArray(v.versions) ? v.versions : []).flatMap(
      (raw) => version(raw) ?? [],
    );
    return {
      ok: true,
      value: {
        file: v.file,
        path: v.path,
        deleted: v.deleted === true,
        latest: v.latest,
        versions,
        next: str(v.next) ? v.next : null,
      },
    };
  }

  async version(revision: string): Promise<Read<ServerText>> {
    const read = await this.#ask("version", { revision });
    if (!read.ok) return read;
    const v = read.value;
    const kinds = ["text", "binary", "too-large", "not-kept"] as const;
    const kind = kinds.find((each) => each === v.kind);
    if (kind === undefined || !str(v.revision) || !str(v.path) || !str(v.hash) || !num(v.size)) {
      return { ok: false, problem: "refused" };
    }
    return {
      ok: true,
      value: {
        revision: v.revision,
        file: str(v.file) ? v.file : "",
        path: v.path,
        hash: v.hash,
        size: v.size,
        kind,
        text: kind === "text" && str(v.text) ? v.text : null,
      },
    };
  }

  async name(name: string): Promise<Read<string>> {
    const read = await this.#ask("name", { name });
    if (!read.ok) return read;
    return str(read.value.name)
      ? { ok: true, value: read.value.name }
      : { ok: false, problem: "refused" };
  }
}
