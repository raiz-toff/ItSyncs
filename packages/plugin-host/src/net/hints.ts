/**
 * The hint socket (section 4.2 of the plan): one WebSocket that carries only change hints.
 *
 * Losing it loses no data, because the core pulls on a timer anyway. The token travels in the first
 * message, never in the URL. Each time the socket opens the host tells the core the network is back,
 * because the server sends hints only to devices that made a request since it started.
 */
import {
  type DeviceIdentityPort,
  decodeHint,
  type Hint,
  parseMessageText,
  type VaultId,
} from "@obsidockd/protocol";
import type { HostClock, HostLog, HostRandom } from "../ports.js";

/** The part of `WebSocket` the host uses. The handlers are set once, before anything arrives. */
export interface SocketLike {
  send(text: string): void;
  close(): void;
}
export interface SocketHandlers {
  opened(): void;
  message(data: unknown): void;
  /** Closed or failed. Called at most once counts; later calls are ignored. */
  closed(): void;
}
export type SocketFactory = (url: string, handlers: SocketHandlers) => SocketLike;

export interface HintChannelOptions {
  readonly socket: SocketFactory;
  readonly baseUrl: string;
  readonly vault: VaultId;
  readonly identity: DeviceIdentityPort;
  readonly clock: HostClock;
  readonly random: HostRandom;
  readonly log: HostLog;
  /** X9-C. */
  readonly silenceLimitMs: number | null;
  readonly onHint: (hint: Hint) => void;
  readonly onOpen: () => void;
}

export const FIRST_WAIT_MS = 1_000;
export const LONGEST_WAIT_MS = 300_000;
/** A socket that stayed open this long ends the growing wait. */
export const STEADY_MS = 30_000;

export class HintChannel {
  readonly #options: HintChannelOptions;
  #running = false;
  /** Counts the sockets opened, so a late event of an old one is told apart. */
  #generation = 0;
  #socket: SocketLike | null = null;
  #wait = FIRST_WAIT_MS;
  #retry: unknown = null;
  #steady: unknown = null;
  #silence: unknown = null;

  constructor(options: HintChannelOptions) {
    this.#options = options;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#wait = FIRST_WAIT_MS;
    void this.#connect();
  }

  stop(): void {
    this.#running = false;
    this.#end();
    this.#clear("retry");
  }

  /** The platform says the network is back, or the user returned: try at once. */
  nudge(): void {
    if (!this.#running || this.#socket !== null) return;
    this.#wait = FIRST_WAIT_MS;
    this.#clear("retry");
    void this.#connect();
  }

  async #connect(): Promise<void> {
    const generation = ++this.#generation;
    const current = (): boolean => this.#running && generation === this.#generation;
    let token: string | null = null;
    try {
      token = await this.#options.identity.token();
    } catch {
      // Asked again after the wait.
    }
    if (!current()) return;
    if (token === null) return this.#again();
    const { socket, baseUrl, vault, log, onHint, onOpen } = this.#options;
    const hello = JSON.stringify({ token, vault });
    const closed = (): void => {
      if (!current()) return;
      this.#end();
      log.write("hint-socket-closed");
      this.#again();
    };
    try {
      this.#socket = socket(`${baseUrl.replace(/^http/, "ws")}/sync/live`, {
        opened: () => {
          if (!current()) return;
          try {
            this.#socket?.send(hello);
          } catch {
            closed();
            return;
          }
          log.write("hint-socket-open");
          this.#steady = this.#options.clock.setTimer(() => {
            this.#steady = null;
            this.#wait = FIRST_WAIT_MS;
          }, STEADY_MS);
          this.#heard(closed);
          onOpen();
        },
        message: (data) => {
          if (!current()) return;
          this.#heard(closed);
          const hint = readHint(data);
          if (hint === null) log.write("hint-unreadable");
          else if (hint.vault === vault) onHint(hint);
        },
        closed,
      });
    } catch {
      closed();
    }
  }

  #heard(closed: () => void): void {
    const limit = this.#options.silenceLimitMs;
    if (limit === null) return;
    this.#clear("silence");
    this.#silence = this.#options.clock.setTimer(() => {
      this.#silence = null;
      closed();
    }, limit);
  }

  #again(): void {
    if (!this.#running) return;
    this.#clear("retry");
    const wait = this.#wait;
    this.#wait = Math.min(wait * 2, LONGEST_WAIT_MS);
    // Between half and all of the wait, so devices do not return to a restarted server together.
    const byte = new Uint8Array(1);
    this.#options.random.fill(byte);
    const delay = Math.round(wait / 2 + (wait / 2) * ((byte[0] as number) / 255));
    this.#retry = this.#options.clock.setTimer(() => {
      this.#retry = null;
      void this.#connect();
    }, delay);
  }

  #end(): void {
    this.#generation++;
    const socket = this.#socket;
    this.#socket = null;
    this.#clear("steady");
    this.#clear("silence");
    try {
      socket?.close();
    } catch {
      // Already closed.
    }
  }

  #clear(which: "retry" | "steady" | "silence"): void {
    const { clock } = this.#options;
    if (which === "retry") {
      if (this.#retry !== null) clock.clearTimer(this.#retry);
      this.#retry = null;
    } else if (which === "steady") {
      if (this.#steady !== null) clock.clearTimer(this.#steady);
      this.#steady = null;
    } else {
      if (this.#silence !== null) clock.clearTimer(this.#silence);
      this.#silence = null;
    }
  }
}

function readHint(data: unknown): Hint | null {
  if (typeof data !== "string") return null;
  const parsed = parseMessageText(data);
  if (!parsed.ok) return null;
  const decoded = decodeHint(parsed.value);
  return decoded.ok ? decoded.value : null;
}
