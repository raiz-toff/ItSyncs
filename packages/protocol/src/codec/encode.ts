/** Encoding to the wire form (rules W1 to W3). Encoded messages hold only JSON-safe values. */
import type { Request, Response } from "../messages/all.js";
import type { PresentedEntry } from "../messages/responses.js";
import type { CapabilitiesResponse, Hint } from "../messages/transfer.js";
import { anyRequest, capabilitiesResponse, hint, presentedEntry, response } from "./messages.js";

/** A request in its wire form. A device encodes what the server decodes. */
export function encodeRequest(request: Request): unknown {
  return anyRequest.encode(request);
}

/**
 * A response in its wire form. `Seq` and `Counter` become decimal strings. A result that lacks a
 * field its outcome requires throws `RangeError`, so an incomplete result is never sent.
 */
export function encodeResponse(value: Response): unknown {
  return response.encode(value);
}

export function encodePresentedEntry(entry: PresentedEntry): unknown {
  return presentedEntry.encode(entry);
}

export function encodeCapabilitiesResponse(value: CapabilitiesResponse): unknown {
  return capabilitiesResponse.encode(value);
}

/** The hint carries the vault, the epoch and the head, and nothing else (FR-102). */
export function encodeHint(value: Hint): unknown {
  return hint.encode(value);
}

/** The JSON text of an encoded message (rule W1). */
export function toMessageText(encoded: unknown): string {
  return JSON.stringify(encoded);
}
