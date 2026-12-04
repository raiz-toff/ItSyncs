/**
 * The HTTP port, and its two implementations: over Obsidian's `requestUrl` (the plan's pick, 4.3)
 * and over `fetch`. Both functions are passed in, so this package names no platform API.
 */
export interface HttpAnswer {
  readonly status: number;
  readonly text: string;
}

export interface HttpCall {
  /** Rejects when the transport failed. May never settle (X9-A). */
  readonly answer: Promise<HttpAnswer>;
  /** The host gave up. Ends the request where the platform can. */
  abandon(): void;
}

export interface HttpPort {
  post(url: string, headers: Readonly<Record<string, string>>, body: string): HttpCall;
}

/** The part of `requestUrl` the host uses. It has no timeout and no way to cancel. */
export type RequestUrlLike = (request: {
  readonly url: string;
  readonly method: "POST";
  readonly contentType: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly throw: false;
}) => PromiseLike<{ readonly status: number; readonly text: string }>;

const JSON_TYPE = "application/json";

export function requestUrlHttp(requestUrl: RequestUrlLike): HttpPort {
  return {
    post(url, headers, body) {
      const sent = Promise.resolve().then(() =>
        requestUrl({
          url,
          method: "POST",
          contentType: JSON_TYPE,
          headers: { ...headers },
          body,
          // Every status is read by the client. Obsidian would throw on 400 and above.
          throw: false,
        }),
      );
      return {
        answer: sent.then(({ status, text }) => ({ status, text })),
        abandon: () => {},
      };
    },
  };
}

interface SignalLike {
  readonly aborted: boolean;
}

/** The part of `fetch` the host uses. */
export type FetchLike<Signal extends SignalLike> = (
  url: string,
  init: {
    readonly method: "POST";
    readonly headers: Record<string, string>;
    readonly body: string;
    readonly cache: "no-store";
    readonly credentials: "omit";
    readonly redirect: "error";
    readonly signal: Signal;
  },
) => PromiseLike<{ readonly status: number; text(): PromiseLike<string> }>;

/** `fetch` is bound by CORS, so the server must allow the app's origin (X9-B). */
export function fetchHttp<Signal extends SignalLike>(
  fetchLike: FetchLike<Signal>,
  newAbort: () => { readonly signal: Signal; abort(): void },
): HttpPort {
  return {
    post(url, headers, body) {
      const control = newAbort();
      const sent = Promise.resolve().then(async () => {
        const answer = await fetchLike(url, {
          method: "POST",
          headers: { "Content-Type": JSON_TYPE, ...headers },
          body,
          cache: "no-store",
          credentials: "omit",
          // A redirect would carry the token to another place.
          redirect: "error",
          signal: control.signal,
        });
        return { status: answer.status, text: await answer.text() };
      });
      return { answer: sent, abandon: () => control.abort() };
    },
  };
}
