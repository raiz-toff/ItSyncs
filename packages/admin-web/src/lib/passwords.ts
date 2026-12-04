/** What the page checks of a new password before the server does, and where a refusal is said. */
import { SETUP_PROBLEMS, type SetupProblem } from "@obsidockd/ui-admin";
import type { Answer } from "../data/client.js";
import { ACCOUNT, FORGOT, SIGN_IN } from "../words.js";

/** The fewest characters of a password, as the server counts them. */
export const PASSWORD_MIN = 12;

/**
 * Whether a new password is long enough for the server. The server counts the characters of the one
 * form (NFKC) that keyboards write in different ways, so the page counts the same.
 */
export const longEnough = (password: string): boolean =>
  [...password.normalize("NFKC")].length >= PASSWORD_MIN;

/**
 * What is wrong with the setup code, when the server refuses it at a later step than the one it was
 * typed in: it may have expired meanwhile, or been used in another browser. Null: the refusal is
 * about something else.
 */
export function setupCodeProblem(reason: string): SetupProblem | null {
  const named = reason === "rate-limited" ? "too-many-tries" : reason;
  return SETUP_PROBLEMS.find((problem) => problem === named) ?? null;
}

/** Refusals that are about the new password, not about the one that is checked. */
const ABOUT_NEW = ["password-short", "password-long"];

export interface PasswordProblem {
  readonly field: "current" | "password";
  readonly words: string;
}

/** Under which field a change of password that was not done is explained, and how. */
export function changeProblem(answer: Exclude<Answer, { kind: "done" }>): PasswordProblem {
  if (answer.kind === "no-answer") return { field: "current", words: ACCOUNT.notKnown };
  if (ABOUT_NEW.includes(answer.reason)) {
    return { field: "password", words: FORGOT.refused[answer.reason] ?? SIGN_IN.noAnswer };
  }
  return { field: "current", words: SIGN_IN.refused[answer.reason] ?? SIGN_IN.noAnswer };
}
