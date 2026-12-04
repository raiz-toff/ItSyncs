/**
 * The admin's password, kept only as a scrypt hash (OWASP: N=2^17, r=8, p=1). One check takes 128 MiB
 * and a good part of a second, so one runs at a time and only a few may wait.
 */
import { randomBytes, type ScryptOptions, scrypt, timingSafeEqual } from "node:crypto";

export interface ScryptCost {
  readonly N: number;
  readonly r: number;
  readonly p: number;
}

export const SCRYPT_COST: ScryptCost = { N: 2 ** 17, r: 8, p: 1 };
export const PASSWORD_MIN = 12;
/** In UTF-8 bytes. Nothing is ever cut off: a longer one is refused. */
export const PASSWORD_MAX_BYTES = 1024;
export const CHECKS_WAITING = 8;
const HASH_BYTES = 32;
const SALT_BYTES = 16;
const KEPT =
  /^scrypt\$(\d{1,8})\$(\d{1,3})\$(\d{1,3})\$([A-Za-z0-9_-]{16,64})\$([A-Za-z0-9_-]{43})$/;

/** One form for text that keyboards write in different ways. */
const written = (password: string): string => password.normalize("NFKC");

export function passwordProblem(password: unknown): "password-short" | "password-long" | null {
  if (typeof password !== "string") return "password-short";
  const text = written(password);
  if (Buffer.byteLength(text, "utf8") > PASSWORD_MAX_BYTES) return "password-long";
  return [...text].length < PASSWORD_MIN ? "password-short" : null;
}

/** A password that may be checked at all. The limits of a new one do not count here. */
export function isCheckable(password: unknown): password is string {
  if (typeof password !== "string" || password === "") return false;
  return Buffer.byteLength(written(password), "utf8") <= PASSWORD_MAX_BYTES;
}

function derive(password: string, salt: Uint8Array, cost: ScryptCost): Promise<Buffer> {
  const options: ScryptOptions = { ...cost, maxmem: 256 * cost.N * cost.r };
  return new Promise((resolve, reject) => {
    scrypt(written(password), salt, HASH_BYTES, options, (cause, key) => {
      if (cause === null) resolve(key);
      else reject(cause);
    });
  });
}

export class Passwords {
  readonly #cost: ScryptCost;
  #waiting = 0;
  #last: Promise<unknown> = Promise.resolve();

  constructor(cost: ScryptCost = SCRYPT_COST) {
    this.#cost = cost;
  }

  /** Null when too many wait. */
  #inTurn<T>(work: () => Promise<T>): Promise<T> | null {
    if (this.#waiting >= CHECKS_WAITING) return null;
    this.#waiting++;
    const turn = this.#last.then(work).finally(() => {
      this.#waiting--;
    });
    this.#last = turn.catch(() => {});
    return turn;
  }

  /** The text to keep, or null when too many wait. */
  hash(password: string): Promise<string> | null {
    return this.#inTurn(async () => {
      const salt = randomBytes(SALT_BYTES);
      const key = await derive(password, salt, this.#cost);
      const { N, r, p } = this.#cost;
      return `scrypt$${N}$${r}$${p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
    });
  }

  /** Whether the password is the kept one. Null when too many wait. */
  matches(password: string, kept: string): Promise<boolean> | null {
    const parts = KEPT.exec(kept);
    if (parts === null) throw new Error("the kept password cannot be read");
    const [, N, r, p, salt = "", key = ""] = parts;
    const cost = { N: Number(N), r: Number(r), p: Number(p) };
    return this.#inTurn(async () => {
      const found = await derive(password, Buffer.from(salt, "base64url"), cost);
      return timingSafeEqual(found, Buffer.from(key, "base64url"));
    });
  }

  /** Resolves once no check runs or waits. */
  async idle(): Promise<void> {
    while (this.#waiting > 0) {
      await this.#last;
      // Whoever waited for it goes on first, and may have another to check.
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}
