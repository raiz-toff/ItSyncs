/** Reading one JSON body: bounded, strict UTF-8, strict JSON, an object, and not too deep. */
import type { IncomingMessage } from "node:http";
import { parseMessageText } from "@obsidockd/protocol";
import { type Budget, MAX_JSON_DEPTH } from "./limits.js";

export type BodyRefusal =
  | "not-json-type"
  | "encoded-body"
  | "too-large"
  | "server-busy"
  | "not-utf8"
  | "not-json"
  | "too-deep"
  | "not-an-object"
  | "client-gone";

export type Body =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly refusal: BodyRefusal };

export const REFUSAL_STATUS: Readonly<Record<BodyRefusal, number>> = {
  "not-json-type": 415,
  "encoded-body": 415,
  "too-large": 413,
  "server-busy": 503,
  "not-utf8": 400,
  "not-json": 400,
  "too-deep": 400,
  "not-an-object": 400,
  "client-gone": 400,
};

function refused(refusal: BodyRefusal): Body {
  return { ok: false, refusal };
}

/** The problem the headers alone show, so nothing of the body is read. */
export function headerRefusal(request: IncomingMessage, limit: number): BodyRefusal | null {
  const type = (request.headers["content-type"] ?? "").toLowerCase();
  if (!/^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?\s*$/.test(type)) {
    return "not-json-type";
  }
  if ((request.headers["content-encoding"] ?? "identity").toLowerCase() !== "identity") {
    return "encoded-body";
  }
  const declared = Number(request.headers["content-length"] ?? 0);
  return declared > limit ? "too-large" : null;
}

/**
 * The memory one request's body holds, counted against every budget until `release`. A parsed body
 * lives on while its request waits its turn, so the caller releases it only once it is answered.
 */
export class BodyLease {
  readonly #budgets: readonly Budget[];
  #taken = 0;

  constructor(budgets: readonly Budget[]) {
    this.#budgets = budgets;
  }

  take(amount: number): boolean {
    for (const [index, budget] of this.#budgets.entries()) {
      if (budget.take(amount)) continue;
      for (const before of this.#budgets.slice(0, index)) before.give(amount);
      return false;
    }
    this.#taken += amount;
    return true;
  }

  release(): void {
    for (const budget of this.#budgets) budget.give(this.#taken);
    this.#taken = 0;
  }
}

/**
 * Reads the body up to `limit`. `accepted` is called once the headers are in order, so a client
 * that asked first is told to send the body only then. A refusal leaves the rest unread, and the
 * connection open for the answer.
 */
export function readBody(
  request: IncomingMessage,
  limit: number,
  lease: BodyLease,
  accepted: () => void = () => {},
): Promise<Body> {
  const early = headerRefusal(request, limit);
  if (early !== null) return Promise.resolve(refused(early));
  accepted();
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (body: Body): void => {
      request.off("data", onData).off("end", onEnd).off("close", onGone).off("error", onGone);
      request.pause();
      resolve(body);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > limit) finish(refused("too-large"));
      else if (!lease.take(chunk.length)) finish(refused("server-busy"));
      else chunks.push(chunk);
    };
    const onEnd = (): void => finish(parseBody(Buffer.concat(chunks)));
    const onGone = (): void => finish(refused("client-gone"));
    request.on("data", onData).on("end", onEnd).on("close", onGone).on("error", onGone);
  });
}

/** Never reports what the text held, because the reason may reach a log. */
export function parseBody(bytes: Uint8Array): Body {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return refused("not-utf8");
  }
  const parsed = parseMessageText(text);
  if (!parsed.ok) return refused("not-json");
  const value = parsed.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return refused("not-an-object");
  }
  if (tooDeep(value)) return refused("too-deep");
  return { ok: true, value: value as Record<string, unknown> };
}

/** Walks with a stack of its own, so a deep body cannot exhaust the call stack. */
function tooDeep(root: object): boolean {
  const stack: { readonly value: object; readonly depth: number }[] = [{ value: root, depth: 1 }];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (next.depth > MAX_JSON_DEPTH) return true;
    for (const child of Object.values(next.value) as unknown[]) {
      if (typeof child === "object" && child !== null) {
        stack.push({ value: child, depth: next.depth + 1 });
      }
    }
  }
  return false;
}
