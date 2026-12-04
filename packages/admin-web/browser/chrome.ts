/**
 * A browser for the checks, driven over its own debugging protocol. No package is needed: Node has
 * the WebSocket. The browser that is found first is used, or the one that `ITSYNCS_CHROME` names.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const PLACES = [
  process.env.ITSYNCS_CHROME ?? "",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export const chromePath = (): string | null =>
  PLACES.find((p) => p !== "" && existsSync(p)) ?? null;

type Params = Record<string, unknown>;

class Connection {
  readonly #socket: WebSocket;
  #next = 1;
  readonly #open = new Map<number, { ok: (v: Params) => void; no: (e: Error) => void }>();
  onEvent: ((method: string, params: Params, session: string) => void) | null = null;

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", (e) => {
      const m = JSON.parse(String(e.data)) as {
        id?: number;
        result?: Params;
        error?: { message: string };
        method?: string;
        params?: Params;
        sessionId?: string;
      };
      if (m.id === undefined) {
        this.onEvent?.(m.method ?? "", m.params ?? {}, m.sessionId ?? "");
        return;
      }
      const waiting = this.#open.get(m.id);
      this.#open.delete(m.id);
      if (m.error !== undefined) waiting?.no(new Error(m.error.message));
      else waiting?.ok(m.result ?? {});
    });
  }

  send(method: string, params: Params = {}, sessionId?: string): Promise<Params> {
    const id = this.#next++;
    this.#socket.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((ok, no) => this.#open.set(id, { ok, no }));
  }

  close(): void {
    this.#socket.close();
  }
}

export interface Look {
  readonly width: number;
  readonly height: number;
  readonly dark?: boolean;
  readonly touch?: boolean;
  readonly reducedMotion?: boolean;
  readonly forcedColors?: boolean;
  /** What a person reaches with the zoom of the browser: the page gets that much narrower. */
  readonly zoom?: number;
}

const KEY_CODES: Readonly<Record<string, number>> = {
  Enter: 13,
  Escape: 27,
  Tab: 9,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Home: 36,
  End: 35,
  " ": 32,
};

export class Page {
  readonly #c: Connection;
  readonly #session: string;
  /** Errors of the page, and what its policy refused. */
  readonly problems: string[] = [];
  /** The address of everything it asked for. */
  readonly requests: string[] = [];

  constructor(c: Connection, session: string) {
    this.#c = c;
    this.#session = session;
  }

  event(method: string, params: Params): void {
    if (method === "Runtime.exceptionThrown") {
      this.problems.push(JSON.stringify(params.exceptionDetails).slice(0, 400));
    }
    if (method === "Log.entryAdded") {
      const entry = params.entry as { level: string; text: string; url?: string };
      if (entry.level === "error") this.problems.push(`${entry.text} ${entry.url ?? ""}`);
    }
    if (method === "Runtime.consoleAPICalled" && params.type === "error") {
      this.problems.push(JSON.stringify(params.args).slice(0, 400));
    }
    // The page asks before it is closed while something waits. Here it may always be closed.
    if (method === "Page.javascriptDialogOpening") {
      void this.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => undefined);
    }
    if (method === "Network.requestWillBeSent") {
      this.requests.push((params.request as { url: string }).url);
    }
  }

  send(method: string, params: Params = {}): Promise<Params> {
    return this.#c.send(method, params, this.#session);
  }

  /** The page as a printer gets it, or as the screen shows it again. */
  async printing(on: boolean): Promise<void> {
    await this.send("Emulation.setEmulatedMedia", { media: on ? "print" : "" });
  }

  async look(look: Look): Promise<void> {
    const zoom = look.zoom ?? 1;
    await this.send("Emulation.setDeviceMetricsOverride", {
      width: Math.round(look.width / zoom),
      height: Math.round(look.height / zoom),
      deviceScaleFactor: zoom,
      mobile: look.touch === true,
    });
    await this.send("Emulation.setTouchEmulationEnabled", { enabled: look.touch === true });
    await this.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: look.dark === true ? "dark" : "light" },
        {
          name: "prefers-reduced-motion",
          value: look.reducedMotion === true ? "reduce" : "no-preference",
        },
        { name: "forced-colors", value: look.forcedColors === true ? "active" : "none" },
      ],
    });
  }

  async open(url: string): Promise<void> {
    await this.send("Page.navigate", { url: "about:blank" });
    await this.send("Page.navigate", { url });
    await this.until("document.readyState === 'complete' && document.querySelector('h1') !== null");
  }

  /** Goes to another place of the same page. */
  async hash(hash: string): Promise<void> {
    await this.run(`location.hash = ${JSON.stringify(hash)}`);
    await this.settle();
  }

  async run<T = unknown>(expression: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails !== undefined)
      throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 600));
    return (r.result as { value: T }).value;
  }

  async until(expression: string, ms = 10_000): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await this.run<boolean>(expression).catch(() => false)) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`did not become true: ${expression}`);
  }

  /** Two frames, and the end of what moves. */
  async settle(): Promise<void> {
    await this.run(
      `new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => {
        const list = document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity);
        Promise.race([
          Promise.allSettled(list.map((a) => a.finished)),
          new Promise((r) => setTimeout(r, 600)),
        ]).then(() => ok(true));
      })))`,
    );
  }

  async press(key: string, modifiers: { ctrl?: boolean; shift?: boolean } = {}): Promise<void> {
    const flags = (modifiers.ctrl === true ? 2 : 0) + (modifiers.shift === true ? 8 : 0);
    const text = key === "Enter" ? "\r" : key.length === 1 && flags === 0 ? key : undefined;
    const params = {
      key,
      code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
      windowsVirtualKeyCode: KEY_CODES[key] ?? key.toUpperCase().charCodeAt(0),
      modifiers: flags,
    };
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", ...params, text });
    // A finger is never faster than this.
    if (key.startsWith("Arrow")) await new Promise((r) => setTimeout(r, 40));
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
    await this.settle();
  }

  async type(text: string): Promise<void> {
    await this.send("Input.insertText", { text });
    await this.settle();
  }

  /** Presses the middle of the first element that fits, as a pointer would. */
  async click(selector: string, words?: string): Promise<void> {
    const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => ${
      words === undefined ? "true" : `e.textContent.trim().startsWith(${JSON.stringify(words)})`
    } && e.getClientRects().length > 0)`;
    await this.until(`${find} !== undefined`);
    const [x, y] = await this.run<[number, number]>(
      `(() => { const e = ${find}; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`,
    );
    const at = { x, y, button: "left", clickCount: 1 };
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", ...at });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at });
    await this.settle();
  }

  async shot(full = false): Promise<Buffer> {
    const r = await this.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: full,
    });
    return Buffer.from(String(r.data), "base64");
  }
}

export class Browser {
  readonly #child: ChildProcess;
  readonly #c: Connection;
  readonly #folder: string;
  readonly #pages = new Map<string, Page>();

  private constructor(child: ChildProcess, c: Connection, folder: string) {
    this.#child = child;
    this.#c = c;
    this.#folder = folder;
    c.onEvent = (method, params, session) => this.#pages.get(session)?.event(method, params);
  }

  /** `more` are switches of the browser's command line that a check needs besides the usual. */
  static async start(more: readonly string[] = []): Promise<Browser> {
    const program = chromePath();
    if (program === null) throw new Error("no browser was found; name one in ITSYNCS_CHROME");
    const folder = mkdtempSync(path.join(tmpdir(), "itsyncs-chrome-"));
    const child = spawn(program, [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${folder}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--hide-scrollbars",
      ...more,
      "about:blank",
    ]);
    const url = await new Promise<string>((ok, no) => {
      let text = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        text += chunk.toString();
        const found = /DevTools listening on (ws:\S+)/.exec(text)?.[1];
        if (found !== undefined) ok(found);
      });
      child.once("exit", () => no(new Error(`the browser ended: ${text.slice(0, 300)}`)));
      setTimeout(() => no(new Error("the browser did not start")), 30_000).unref();
    });
    const socket = new WebSocket(url);
    await new Promise((ok) => socket.addEventListener("open", ok, { once: true }));
    return new Browser(child, new Connection(socket), folder);
  }

  /** A page with a storage of its own, unless it shares one. */
  async page(shared?: string): Promise<{ readonly page: Page; readonly context: string }> {
    const context =
      shared ?? String((await this.#c.send("Target.createBrowserContext")).browserContextId);
    const target = await this.#c.send("Target.createTarget", {
      url: "about:blank",
      browserContextId: context,
    });
    const { sessionId } = await this.#c.send("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true,
    });
    const session = String(sessionId);
    const page = new Page(this.#c, session);
    this.#pages.set(session, page);
    for (const domain of ["Page", "Runtime", "Network", "Log"]) await page.send(`${domain}.enable`);
    // A page behind another one goes on drawing.
    await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    return { page, context };
  }

  /** Lets the pages of this storage read and write the clipboard, as a person would allow it. */
  async allowClipboard(context: string): Promise<void> {
    await this.#c.send("Browser.grantPermissions", {
      permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
      browserContextId: context,
    });
  }

  async stop(): Promise<void> {
    await this.#c.send("Browser.close").catch(() => undefined);
    this.#c.close();
    this.#child.kill();
    await new Promise((r) => setTimeout(r, 300));
    try {
      rmSync(this.#folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // The system still holds a file of it. The folder is in the temporary folder.
    }
  }
}
