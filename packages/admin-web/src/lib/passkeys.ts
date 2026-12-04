/**
 * Passkeys in the browser: asking the browser to make one, or to find one and let it answer the
 * server's question. The browser shows its own window for that. What comes back is one of few
 * things, and the page has words for each: it was done, nothing was chosen, or it did not work.
 */
import {
  browserSupportsWebAuthn,
  browserSupportsWebAuthnAutofill,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  startAuthentication,
  startRegistration,
  WebAuthnAbortService,
  WebAuthnError,
} from "@simplewebauthn/browser";
import type { PasskeyOptions } from "../data/client.js";

export type Ceremony =
  /** What the browser gave, to be sent to the server as it is. */
  | { readonly kind: "done"; readonly passkey: unknown }
  /** The owner closed the browser's window, chose nothing, or it waited too long. */
  | { readonly kind: "cancelled" }
  /** Another request of this page took its place. Nothing is said about it. */
  | { readonly kind: "replaced" }
  /** This device or password manager has a passkey for this server already. */
  | { readonly kind: "exists" }
  /** The browser takes no passkey at this address. */
  | { readonly kind: "address" }
  | { readonly kind: "failed" };

/** Why this browser can use no passkey on this page, or null when it can. */
export function browserProblem(): "plain" | "browser" | null {
  if (typeof window === "undefined") return "browser";
  // A browser offers passkeys only to a page it reached safely.
  if (!window.isSecureContext) return "plain";
  return browserSupportsWebAuthn() ? null : "browser";
}

/** Whether the browser can offer passkeys in the list it shows below a password field. */
export async function autofillOffered(): Promise<boolean> {
  if (browserProblem() !== null) return false;
  return browserSupportsWebAuthnAutofill().catch(() => false);
}

function resultOf(cause: unknown): Ceremony {
  const name = cause instanceof Error ? cause.name : "";
  const code = cause instanceof WebAuthnError ? cause.code : "";
  if (code === "ERROR_CEREMONY_ABORTED" || name === "AbortError") return { kind: "replaced" };
  if (code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED") return { kind: "exists" };
  if (code === "ERROR_INVALID_DOMAIN" || code === "ERROR_INVALID_RP_ID") return { kind: "address" };
  if (name === "SecurityError") return { kind: "address" };
  // A browser says the same for "closed", "nothing chosen" and "waited too long", on purpose.
  if (name === "NotAllowedError") return { kind: "cancelled" };
  return { kind: "failed" };
}

/** Asks the browser to make a passkey. Its window opens at once. */
export async function makePasskey(options: PasskeyOptions): Promise<Ceremony> {
  try {
    const optionsJSON = options as unknown as PublicKeyCredentialCreationOptionsJSON;
    return { kind: "done", passkey: await startRegistration({ optionsJSON }) };
  } catch (cause) {
    return resultOf(cause);
  }
}

/**
 * Asks the browser for a passkey's answer. With `autofill` no window opens: the browser offers the
 * passkeys it knows in the list below the password field, and this waits until one is chosen.
 */
export async function findPasskey(options: PasskeyOptions, autofill = false): Promise<Ceremony> {
  try {
    const optionsJSON = options as unknown as PublicKeyCredentialRequestOptionsJSON;
    const passkey = await startAuthentication({ optionsJSON, useBrowserAutofill: autofill });
    return { kind: "done", passkey };
  } catch (cause) {
    return resultOf(cause);
  }
}

/** Ends whatever waits in the browser, for a page that goes on to something else. */
export function stopPasskeys(): void {
  WebAuthnAbortService.cancelCeremony();
}

const BROWSERS: readonly (readonly [RegExp, string])[] = [
  [/\bEdg(?:e|A|iOS)?\//, "Edge"],
  [/\bOPR\//, "Opera"],
  [/\bFirefox\/|\bFxiOS\//, "Firefox"],
  // Without a word's edge before it: a browser that is driven calls itself "HeadlessChrome".
  [/Chrome\/|\bCriOS\//, "Chrome"],
  [/\bSafari\//, "Safari"],
];
const SYSTEMS: readonly (readonly [RegExp, string])[] = [
  [/\biPhone\b/, "iPhone"],
  [/\biPad\b/, "iPad"],
  [/\bAndroid\b/, "Android"],
  [/\bWindows\b/, "Windows"],
  [/\bMac OS X\b|\bMacintosh\b/, "Mac"],
  [/\bCrOS\b/, "Chromebook"],
  [/\bLinux\b/, "Linux"],
];

/**
 * A name to begin with, from what the browser says it is: "Chrome on Windows". Null when it says
 * nothing that is known. The owner can type another, as the passkey may be kept somewhere else.
 */
export function deviceName(userAgent: string): string | null {
  const browser = BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1] ?? null;
  const system = SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1] ?? null;
  if (browser === null) return system;
  return system === null ? browser : `${browser} on ${system}`;
}
