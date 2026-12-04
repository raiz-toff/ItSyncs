/** Small doubles for tests of the host. */
import type { CanonicalKey, PathPolicy, VaultPath } from "@obsidockd/protocol";
import type { SocketFactory, SocketHandlers } from "../net/hints.js";
import type {
  HostLog,
  HostRandom,
  LogCode,
  LogValue,
  RunGuard,
  VaultNotices,
  WithheldReason,
} from "../ports.js";

/** NFC plus lower case: what the paths rule of the constitution asks for, for tests alone. */
export class NfcPathPolicy implements PathPolicy {
  check(path: VaultPath): { ok: true } | { ok: false; reason: string } {
    if (path === "" || path.startsWith("/")) return { ok: false, reason: "not-relative" };
    const bad = path.split("/").some((name) => name === "" || name === "." || name === "..");
    return bad ? { ok: false, reason: "escapes-vault" } : { ok: true };
  }

  canonicalKey(path: VaultPath): CanonicalKey {
    return path.normalize("NFC").toLowerCase().normalize("NFC") as CanonicalKey;
  }

  sameKey(a: VaultPath, b: VaultPath): boolean {
    return this.canonicalKey(a) === this.canonicalKey(b);
  }

  isAncestor(ancestor: VaultPath, descendant: VaultPath): boolean {
    return this.canonicalKey(descendant).startsWith(`${this.canonicalKey(ancestor)}/`);
  }

  inSyncedSet(path: VaultPath): boolean {
    return this.check(path).ok && !path.startsWith(".") && !path.includes("/.");
  }
}

export class RecordingLog implements HostLog {
  readonly lines: { readonly code: LogCode; readonly fields: Record<string, LogValue> }[] = [];

  write(code: LogCode, fields: Readonly<Record<string, LogValue>> = {}): void {
    this.lines.push({ code, fields: { ...fields } });
  }

  count(code: LogCode): number {
    return this.lines.filter((line) => line.code === code).length;
  }
}

export class RecordingNotices implements VaultNotices {
  readonly withheldFiles: { readonly path: VaultPath; readonly reason: WithheldReason }[] = [];
  readonly recoveredFiles: VaultPath[] = [];

  withheld(path: VaultPath, reason: WithheldReason): void {
    this.withheldFiles.push({ path, reason });
  }

  recovered(path: VaultPath): void {
    this.recoveredFiles.push(path);
  }
}

/** A small deterministic generator (mulberry32). */
export function seededRandom(seed: number): HostRandom & { next(below: number): number } {
  let state = seed >>> 0;
  const word = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  return {
    fill(bytes) {
      for (let i = 0; i < bytes.length; i++) bytes[i] = word() & 0xff;
    },
    next: (below) => word() % below,
  };
}

/** One lock that every copy made from it shares. */
export class FakeLock {
  #held = false;

  guard(): RunGuard {
    return {
      acquire: async () => {
        if (this.#held) return "busy";
        this.#held = true;
        return {
          release: () => {
            this.#held = false;
          },
        };
      },
    };
  }

  get held(): boolean {
    return this.#held;
  }
}

export class FakeSocket {
  readonly url: string;
  readonly handlers: SocketHandlers;
  readonly sent: string[] = [];
  closed = false;

  constructor(url: string, handlers: SocketHandlers) {
    this.url = url;
    this.handlers = handlers;
  }

  send(text: string): void {
    this.sent.push(text);
  }

  close(): void {
    this.closed = true;
  }
}

/** Every socket opened, in order. */
export class FakeSockets {
  readonly all: FakeSocket[] = [];
  /** When true, opening a socket throws. */
  refuses = false;

  readonly factory: SocketFactory = (url, handlers) => {
    if (this.refuses) throw new Error("no network");
    const socket = new FakeSocket(url, handlers);
    this.all.push(socket);
    return socket;
  };

  get last(): FakeSocket {
    const socket = this.all.at(-1);
    if (socket === undefined) throw new Error("no socket was opened");
    return socket;
  }
}
