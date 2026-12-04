/**
 * The wire protocol over HTTP (section 4 of the plan): one `POST /sync/<kind>` for each message,
 * JSON bodies, the token in the `Authorization` header and never in a URL.
 *
 * The server answers 200 for everything its core produced, a rejection included. Any other status,
 * a body that does not decode, and every failure of the transport are "no response": the device
 * clears nothing and retries with the same operation IDs (FR-042, FR-043).
 */
import {
  type CapabilitiesRequest,
  type CapabilitiesResponse,
  decodeCapabilitiesResponse,
  decodeResponse,
  encodeRequest,
  parseMessageText,
  type Request,
  type Response,
  type SequencedRequest,
  type TransferRequest,
  toMessageText,
} from "@obsidockd/protocol";
import type { HostClock, HostLog } from "../ports.js";
import type { HttpPort } from "./http.js";

/** One request under way. Null stands for "no response". */
export interface Exchange<Answer> {
  readonly answer: Promise<Answer | null>;
  abandon(): void;
}

/** What the driver asks of the network. */
export interface SyncNetwork {
  send(request: SequencedRequest, token: string | null): Exchange<Response>;
  transfer(request: TransferRequest, token: string | null): Exchange<Response>;
  capabilities(request: CapabilitiesRequest): Exchange<CapabilitiesResponse>;
}

/** Words the server's edge turns a request down with, which the user is told. */
export const TURNED_DOWN = ["setup-first", "rate-limited"] as const;
export type TurnedDown = (typeof TURNED_DOWN)[number];

/** An answer that turns a request down is short. A longer one is not the server's. */
const MAX_WORD_ANSWER = 2_000;

function wordOf(text: string): TurnedDown | null {
  if (text.length > MAX_WORD_ANSWER) return null;
  const parsed = parseMessageText(text);
  if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null) return null;
  const { error } = parsed.value as { error?: unknown };
  return TURNED_DOWN.find((word) => word === error) ?? null;
}

/** What the user must be told of a status the core never sees. */
export interface NetworkNotices {
  /** 413: the request is larger than this server or a proxy before it accepts. */
  tooLargeForServer(kind: Request["kind"]): void;
  /** The server answered and did not take the request. The core hears of no answer. */
  turnedDown?(word: TurnedDown): void;
}

export interface HttpSyncClientOptions {
  readonly http: HttpPort;
  /** The server's address with no slash at the end, such as `https://sync.example.org`. */
  readonly baseUrl: string;
  readonly log: HostLog;
  readonly notices: NetworkNotices;
  /** X9-A: how many requests may be open, counting abandoned ones that never settled. */
  readonly maxOpenRequests: number;
  /** X9-A: how long a request that never settles counts as open. */
  readonly forgetOpenRequestMs: number;
  readonly clock: HostClock;
}

export class HttpSyncClient implements SyncNetwork {
  readonly #options: HttpSyncClientOptions;
  /** When each open request left. */
  readonly #open = new Map<object, number>();

  constructor(options: HttpSyncClientOptions) {
    if (
      !/^https?:\/\/[^/?#@]+(\/[^?#]*)?$/.test(options.baseUrl) ||
      options.baseUrl.endsWith("/")
    ) {
      throw new RangeError("the server address must be an http(s) URL with no query and no slash");
    }
    this.#options = options;
  }

  /** Requests that have not settled yet. */
  get open(): number {
    const { clock, forgetOpenRequestMs } = this.#options;
    const oldest = clock.nowMs() - forgetOpenRequestMs;
    for (const [call, left] of this.#open) if (left < oldest) this.#open.delete(call);
    return this.#open.size;
  }

  send(request: SequencedRequest, token: string | null): Exchange<Response> {
    return this.#exchange(request, token, decodeResponse);
  }

  transfer(request: TransferRequest, token: string | null): Exchange<Response> {
    return this.#exchange(request, token, decodeResponse);
  }

  /** No token: a capabilities request names no vault and no device (wire-protocol section 7). */
  capabilities(request: CapabilitiesRequest): Exchange<CapabilitiesResponse> {
    return this.#exchange(request, null, decodeCapabilitiesResponse);
  }

  #exchange<Answer>(
    request: Request,
    token: string | null,
    decode: (raw: unknown) => { ok: true; value: Answer } | { ok: false; reason: string },
  ): Exchange<Answer> {
    const { http, baseUrl, log, notices, maxOpenRequests } = this.#options;
    const open = this.open;
    if (open >= maxOpenRequests) {
      log.write("too-many-open-requests", { open });
      return { answer: Promise.resolve(null), abandon: () => {} };
    }
    const headers: Record<string, string> =
      token === null ? {} : { Authorization: `Bearer ${token}` };
    const call = http.post(
      `${baseUrl}/sync/${request.kind}`,
      headers,
      toMessageText(encodeRequest(request)),
    );
    this.#open.set(call, this.#options.clock.nowMs());
    const read = async (): Promise<Answer | null> => {
      try {
        const { status, text } = await call.answer;
        if (status !== 200) {
          log.write("answer-status", { status });
          if (status === 413) notices.tooLargeForServer(request.kind);
          const word = wordOf(text);
          if (word !== null) notices.turnedDown?.(word);
          return null;
        }
        const parsed = parseMessageText(text);
        const decoded = parsed.ok ? decode(parsed.value) : parsed;
        if (decoded.ok) return decoded.value;
        log.write("answer-unreadable");
        return null;
      } catch {
        return null;
      } finally {
        this.#open.delete(call);
      }
    };
    return { answer: read(), abandon: () => call.abandon() };
  }
}
