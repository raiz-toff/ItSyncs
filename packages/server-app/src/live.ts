/**
 * The live-update socket: `GET /sync/live`, upgraded. It carries hints and nothing else (FR-102).
 *
 * A browser's WebSocket can send no header, so the device's first message is its login. Anything it
 * sends after that ends the socket. A hint only tells a device to pull, so a lost hint loses no data
 * (FR-103), and a slow socket is sent only the newest head once it can take more.
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { type DeviceId, encodeHint, type Hint, toMessageText } from "@obsidockd/protocol";
import type { AuthPort, ConnectionId } from "@obsidockd/server-core";
import { type WebSocket, WebSocketServer } from "ws";
import { parseBody } from "./http/body.js";
import { addressKey, InFlight, LOGINS_PER_ADDRESS, type RateLimiter } from "./http/limits.js";
import type { Origin } from "./http/origin.js";
import { errorFields, type Logger } from "./log.js";

export const LIVE_PATH = "/sync/live";
export const LOGIN_TIMEOUT_MS = 5_000;
export const PING_INTERVAL_MS = 25_000;
const MAX_MESSAGE_BYTES = 4 * 1024;
const MAX_LOGGING_IN = 64;
const MAX_SOCKETS = 1_024;

/** The close codes a device may see, so it can tell "pair again" from "reconnect". */
export const CLOSE = {
  stopping: 1001,
  unexpected: 1008,
  notAuthorized: 4401,
  loginTimeout: 4408,
  replaced: 4409,
} as const;

export interface LiveOptions {
  readonly auth: Pick<AuthPort, "authenticate">;
  readonly originOf: (request: IncomingMessage) => Origin;
  readonly gate: (
    request: IncomingMessage,
    origin: Origin,
  ) => { status: number; error: string } | null;
  readonly anonymous: RateLimiter;
  readonly log: Logger;
  readonly loginTimeoutMs?: number;
  readonly pingIntervalMs?: number;
}

interface Session {
  readonly device: DeviceId;
  readonly vault: string;
  readonly socket: WebSocket;
  sending: boolean;
  /** The newest hint that waits for the socket, while it is busy. */
  next: Hint | null;
  answered: boolean;
}

/** The connection the machine addresses a device's hints to. */
export function liveConnection(device: DeviceId): ConnectionId {
  return `live:${device}`;
}

export class LiveSockets {
  readonly #options: LiveOptions;
  readonly #server = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
    clientTracking: false,
  });
  readonly #sessions = new Map<ConnectionId, Session>();
  readonly #loggingIn = new Set<WebSocket>();
  readonly #logins = new InFlight();
  /** Devices that were removed, so a login under way at that moment opens nothing. */
  readonly #removed = new Set<DeviceId>();
  readonly #pings: NodeJS.Timeout;
  #closing = false;

  constructor(options: LiveOptions) {
    this.#options = options;
    this.#pings = setInterval(() => this.#ping(), options.pingIntervalMs ?? PING_INTERVAL_MS);
    this.#pings.unref();
  }

  count(): number {
    return this.#sessions.size;
  }

  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    // Until the WebSocket takes over, an error on the raw socket has no other listener.
    const onError = (): void => {
      socket.destroy();
    };
    socket.on("error", onError);
    const origin = this.#options.originOf(request);
    const refusal = this.#refusal(request, origin);
    if (refusal !== null) {
      const reason = { 403: "Forbidden", 404: "Not Found", 429: "Too Many Requests" };
      const text = reason[refusal as keyof typeof reason] ?? "Service Unavailable";
      const line = `HTTP/1.1 ${refusal} ${text}\r\n`;
      socket.end(`${line}connection: close\r\ncontent-length: 0\r\n\r\n`, () => socket.destroy());
      return;
    }
    const address = addressKey(origin.address);
    if (!this.#logins.take(address, LOGINS_PER_ADDRESS)) {
      socket.destroy();
      return;
    }
    let held = true;
    const release = (): void => {
      if (held) this.#logins.give(address);
      held = false;
    };
    // The upgrade itself may still fail, and then only the raw socket says so.
    socket.once("close", release);
    this.#server.handleUpgrade(request, socket, head, (client) => {
      socket.removeListener("error", onError);
      this.#login(client, address, release);
    });
  }

  #refusal(request: IncomingMessage, origin: Origin): number | null {
    if (request.url !== LIVE_PATH) return 404;
    if (this.#closing) return 503;
    const gated = this.#options.gate(request, origin);
    if (gated !== null) return gated.status;
    if (!this.#options.anonymous.take(addressKey(origin.address))) return 429;
    const full = this.#sessions.size + this.#loggingIn.size >= MAX_SOCKETS;
    return full || this.#loggingIn.size >= MAX_LOGGING_IN ? 503 : null;
  }

  /** Waits for the one login message. The address's allowance comes back when it is right. */
  #login(socket: WebSocket, address: string, release: () => void): void {
    this.#loggingIn.add(socket);
    let session: Session | null = null;
    let received = false;
    const timeout = setTimeout(
      () => end(CLOSE.loginTimeout),
      this.#options.loginTimeoutMs ?? LOGIN_TIMEOUT_MS,
    );
    const end = (code: number): void => {
      clearTimeout(timeout);
      this.#loggingIn.delete(socket);
      closeSocket(socket, code);
    };
    socket.on("error", () => socket.terminate());
    socket.on("pong", () => {
      if (session !== null) session.answered = true;
    });
    socket.on("close", () => {
      clearTimeout(timeout);
      this.#loggingIn.delete(socket);
      if (session !== null) this.#forget(session);
    });
    socket.on("message", (data, isBinary) => {
      if (received || isBinary) {
        end(CLOSE.unexpected);
        return;
      }
      received = true;
      this.#authenticate(data)
        .then((who) => {
          if (!this.#loggingIn.has(socket)) return;
          if (who === null || this.#removed.has(who.device)) {
            end(CLOSE.notAuthorized);
            return;
          }
          clearTimeout(timeout);
          this.#loggingIn.delete(socket);
          release();
          this.#options.anonymous.refund(address);
          session = { ...who, socket, sending: false, next: null, answered: true };
          this.#open(session);
        })
        .catch((cause: unknown) => {
          this.#options.log.error("live-login-failed", errorFields(cause));
          end(CLOSE.unexpected);
        });
    });
  }

  async #authenticate(data: Buffer): Promise<{ device: DeviceId; vault: string } | null> {
    const message = parseBody(data);
    if (!message.ok) return null;
    const { token, vault, ...rest } = message.value;
    if (typeof token !== "string" || typeof vault !== "string") return null;
    if (Object.keys(rest).length > 0) return null;
    const auth = await this.#options.auth.authenticate(token, vault);
    return auth.kind === "valid" ? { device: auth.device, vault } : null;
  }

  #open(session: Session): void {
    const name = liveConnection(session.device);
    const before = this.#sessions.get(name);
    this.#sessions.set(name, session);
    if (before !== undefined) closeSocket(before.socket, CLOSE.replaced);
    const { device, vault } = session;
    this.#options.log.info("live-opened", { device, vault, count: this.#sessions.size });
  }

  #forget(session: Session): void {
    const name = liveConnection(session.device);
    if (this.#sessions.get(name) !== session) return;
    this.#sessions.delete(name);
    this.#options.log.info("live-closed", { device: session.device, vault: session.vault });
  }

  /** The driver's `send` to a live-update connection. With no socket the hint is dropped. */
  deliver(connection: ConnectionId, hint: Hint): void {
    const session = this.#sessions.get(connection);
    if (session === undefined || session.vault !== hint.vault) return;
    session.next = hint;
    this.#flush(session);
  }

  /** One frame at a time, so nothing piles up behind a socket that cannot take it. */
  #flush(session: Session): void {
    const hint = session.next;
    if (hint === null || session.sending) return;
    session.next = null;
    session.sending = true;
    session.socket.send(toMessageText(encodeHint(hint)), (error) => {
      session.sending = false;
      if (error) session.socket.terminate();
      else this.#flush(session);
    });
  }

  /** A removed device's socket ends at once. */
  endDevice(device: DeviceId): void {
    this.#removed.add(device);
    const session = this.#sessions.get(liveConnection(device));
    if (session === undefined) return;
    this.#forget(session);
    closeSocket(session.socket, CLOSE.notAuthorized);
  }

  /** A socket that missed a whole interval is gone. */
  #ping(): void {
    for (const session of [...this.#sessions.values()]) {
      if (!session.answered) {
        this.#forget(session);
        session.socket.terminate();
        continue;
      }
      session.answered = false;
      session.socket.ping();
    }
  }

  close(): void {
    this.#closing = true;
    clearInterval(this.#pings);
    const sockets = [
      ...[...this.#sessions.values()].map((session) => session.socket),
      ...this.#loggingIn,
    ];
    this.#sessions.clear();
    this.#loggingIn.clear();
    for (const socket of sockets) closeSocket(socket, CLOSE.stopping);
  }
}

/** Closes politely, and ends the connection if the other side does not answer. */
function closeSocket(socket: WebSocket, code: number): void {
  socket.close(code);
  const timer = setTimeout(() => socket.terminate(), 1_000);
  timer.unref();
  socket.on("close", () => clearTimeout(timer));
}
