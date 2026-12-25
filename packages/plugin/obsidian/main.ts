/** The plugin's entry: the one file that names Obsidian and the browser. */
import type { ObsidianApi, Plugin as PluginLike } from "@obsidockd/obsidian-host";
import {
  COPIED_NOTICE,
  checkTestVault,
  copyOldRecords,
  type InterfaceEnvironment,
  type ObsidianClasses,
  obsidianVaultIo,
  PANEL_VIEW_TYPE,
  PluginApp,
  type PluginEnvironment,
  type VaultLike,
} from "@obsidockd/plugin";
import type { HostPlatform, RequestUrlLike, SocketFactory } from "@obsidockd/plugin-host";
import type { IdbFactory, LockManagerLike, StorageManagerLike } from "@obsidockd/plugin-store";
import * as obsidian from "obsidian";

/** The published types, checked against the parts this plugin names. */
const classes: ObsidianClasses = obsidian;
const api = obsidian as unknown as ObsidianApi;

/**
 * Set by the build (`RELEASE_BEHAVIOUR` in `build.mjs`). False: the plugin works in a test vault
 * only. True: no note marks the vault, and the person's consent is asked once.
 */
declare const ITSYNCS_RELEASE_BEHAVIOUR: boolean;
const RELEASE: boolean = ITSYNCS_RELEASE_BEHAVIOUR;

const LONG_PRESS_MS = 500;
const TYPING_MS = 1_500;

export default class SyncPrototype extends obsidian.Plugin {
  #app: PluginApp | null = null;
  #unloaded = false;
  #typedAt = Number.NEGATIVE_INFINITY;

  override async onload(): Promise<void> {
    const vault: VaultLike = this.app.vault;
    // The one thing read of a vault before it says that it is a test vault: the note itself.
    const answer = RELEASE ? null : await checkTestVault(vault.adapter);
    if (this.#unloaded) return;
    // What the plugin kept under its name from before the product's rename, copied once.
    const copied = copyOldRecords(this.app);
    const app = new PluginApp({
      env: this.#environment(vault),
      ui: this.#interface(),
      release: RELEASE,
      ...(answer === null ? {} : { refusal: answer.ok ? null : answer.why }),
    });
    this.#app = app;
    this.addSettingTab(new SyncTab(this, app));
    for (const action of new Set(["itsyncs", this.manifest.id])) {
      this.registerObsidianProtocolHandler(action, (params) => void app.link(params));
    }
    this.registerDomEvent(activeDocument, "visibilitychange", () =>
      app.appState(activeDocument.visibilityState === "hidden" ? "background" : "returned-to-app"),
    );
    this.registerDomEvent(window, "online", () => app.appState("network-regained"));
    this.registerDomEvent(activeDocument, "keydown", () => {
      this.#typedAt = performance.now();
    });
    this.app.workspace.onLayoutReady(() => void app.layoutReady());
    if (copied) {
      const words = activeDocument.createDocumentFragment();
      words.createEl("strong", { text: COPIED_NOTICE.title });
      words.createEl("p", { text: COPIED_NOTICE.text });
      new obsidian.Notice(words, 0);
    }
  }

  override onunload(): void {
    this.#unloaded = true;
    void this.#app?.unload();
    this.#app = null;
  }

  #environment(vault: VaultLike): PluginEnvironment {
    const { app } = this;
    const { Platform } = obsidian;
    const platform: HostPlatform = Platform.isIosApp
      ? "ios"
      : Platform.isAndroidApp
        ? "android"
        : Platform.isMacOS
          ? "macos"
          : Platform.isWin
            ? "windows"
            : "linux";
    const request: RequestUrlLike = (wanted) => obsidian.requestUrl(wanted);
    return {
      pluginVersion: this.manifest.version,
      appVersion: obsidian.apiVersion,
      platform,
      phone: Platform.isMobileApp,
      vault,
      vaultFolder: vaultFolderOf(vault.adapter),
      settingsFolder: app.vault.configDir,
      vaultIo: (guard) =>
        obsidianVaultIo({
          vault,
          workspace: app.workspace,
          classes,
          guard,
          changeText: (file, change) => app.vault.process(file as obsidian.TFile, change),
        }),
      storage: app,
      request,
      socket: openSocket,
      online: () => navigator.onLine,
      indexedDB: (window.indexedDB ?? null) as unknown as IdbFactory | null,
      locks: (navigator.locks ?? null) as unknown as LockManagerLike | null,
      storageManager: (navigator.storage ?? null) as StorageManagerLike | null,
      digest: (algorithm, bytes) =>
        window.crypto.subtle.digest(algorithm, bytes as Uint8Array<ArrayBuffer>),
      fill: (bytes) => void window.crypto.getRandomValues(bytes as Uint8Array<ArrayBuffer>),
      nowMs: () => Date.now(),
      monotonicMs: () => performance.now(),
      offsetMinutes: () => -new Date().getTimezoneOffset(),
      locale: () => obsidian.getLanguage(),
      setTimer: (run, delayMs) => window.setTimeout(run, delayMs),
      clearTimer: (handle) => window.clearTimeout(handle as number),
      every: (milliseconds, run) => {
        const handle = window.setInterval(run, milliseconds);
        return () => window.clearInterval(handle);
      },
      copy: (text) => navigator.clipboard.writeText(text),
      changeNote: async (file, change) => {
        await app.vault.process(file as obsidian.TFile, change);
      },
    };
  }

  #interface(): InterfaceEnvironment {
    const { workspace } = this.app;
    const haptics = (
      window as { Capacitor?: { Plugins?: { Haptics?: InterfaceEnvironment["haptics"] } } }
    ).Capacitor?.Plugins?.Haptics;
    return {
      api,
      plugin: this as unknown as PluginLike,
      doc: activeDocument as unknown as InterfaceEnvironment["doc"],
      haptics: haptics ?? {},
      frame: (run) => void window.requestAnimationFrame(run),
      onResize: (element, listener) => {
        const observer = new ResizeObserver(listener);
        observer.observe(element as Element);
        return () => observer.disconnect();
      },
      lessMotion: () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      typing: () => performance.now() - this.#typedAt < TYPING_MS,
      openPanel: async () => {
        const open = workspace.getLeavesOfType(PANEL_VIEW_TYPE)[0];
        const leaf = open ?? workspace.getRightLeaf(false);
        if (leaf === null) return;
        if (open === undefined) await leaf.setViewState({ type: PANEL_VIEW_TYPE, active: true });
        await workspace.revealLeaf(leaf);
      },
      panels: () =>
        workspace
          .getLeavesOfType(PANEL_VIEW_TYPE)
          .map(
            (leaf) => leaf.view as unknown as ReturnType<InterfaceEnvironment["panels"]>[number],
          ),
      rows: (view) => [
        ...(view.contentEl as unknown as HTMLElement).querySelectorAll<HTMLElement>(
          ".itsyncs-item button, .itsyncs-item summary, .itsyncs-row button",
        ),
      ],
      focused: () => activeDocument.activeElement,
      onRowMenu: (view, run) => this.#rowMenu(view.contentEl as unknown as HTMLElement, run),
      openFile: async (file) => {
        await workspace.getLeaf(false).openFile(file as obsidian.TFile);
      },
      openAddress: (address) => void window.open(address, "_blank", "noopener"),
      activePath: () => workspace.getActiveFile()?.path ?? null,
      openPaths: () => {
        const open: string[] = [];
        workspace.iterateAllLeaves((leaf) => {
          const { file } = leaf.view as { file?: { path?: unknown } | null };
          if (typeof file?.path === "string") open.push(file.path);
        });
        return open;
      },
      ...(canDetectQr() ? { scanQr: () => scanQrWithModal(this.app) } : {}),
      openSettings: () => {
        const { setting } = this.app as unknown as {
          setting?: { open(): void; openTabById(id: string): void };
        };
        setting?.open();
        setting?.openTabById(this.manifest.id);
      },
    };
  }

  /** A right click, and a long press where the platform makes no right click of it. */
  #rowMenu(element: HTMLElement, run: (key: string, event: unknown) => void): void {
    const keyOf = (target: EventTarget | null): string | null =>
      target instanceof Element
        ? (target.closest("[data-key]")?.getAttribute("data-key") ?? null)
        : null;
    let press: number | null = null;
    const stop = (): void => {
      if (press !== null) window.clearTimeout(press);
      press = null;
    };
    this.registerDomEvent(element, "contextmenu", (event) => {
      const key = keyOf(event.target);
      if (key === null) return;
      stop();
      event.preventDefault();
      run(key, event);
    });
    if (!obsidian.Platform.isIosApp) return;
    this.registerDomEvent(element, "touchstart", (event) => {
      const key = keyOf(event.target);
      const touch = event.touches[0];
      stop();
      if (key === null || touch === undefined) return;
      const { clientX, clientY } = touch;
      press = window.setTimeout(() => {
        press = null;
        run(key, new MouseEvent("contextmenu", { clientX, clientY }));
      }, LONG_PRESS_MS);
    });
    for (const end of ["touchend", "touchmove", "touchcancel"] as const) {
      this.registerDomEvent(element, end, stop);
    }
  }
}

/**
 * The vault's own folder as the platform names it. A phone gives an address, which is made a plain
 * path. Only the text is used, to see what the folder is inside of and how long it is.
 */
function vaultFolderOf(adapter: object): string | null {
  if (adapter instanceof obsidian.FileSystemAdapter) return adapter.getBasePath();
  if (!(adapter instanceof obsidian.CapacitorAdapter)) return null;
  const address = adapter.getFullPath("").replace(/^file:\/\//, "");
  try {
    return decodeURIComponent(address).replace(/\/+$/, "");
  } catch {
    return address;
  }
}

const openSocket: SocketFactory = (url, handlers) => {
  const socket = new WebSocket(url);
  socket.onopen = () => handlers.opened();
  socket.onmessage = (event) => handlers.message(event.data);
  socket.onclose = () => handlers.closed();
  socket.onerror = () => handlers.closed();
  return { send: (text) => socket.send(text), close: () => socket.close() };
};

class SyncTab extends obsidian.PluginSettingTab {
  readonly #sync: PluginApp;

  constructor(plugin: obsidian.Plugin, sync: PluginApp) {
    super(plugin.app, plugin);
    this.#sync = sync;
  }

  override display(): void {
    this.#sync.settings(this.containerEl);
  }

  override hide(): void {
    this.#sync.settingsHidden();
    super.hide();
  }
}

interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<readonly { readonly rawValue?: string }[]>;
}

type BarcodeDetectorCtor = new (options: {
  readonly formats: readonly string[];
}) => BarcodeDetectorLike;

function qrDetectorCtor(): BarcodeDetectorCtor | null {
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  return typeof ctor === "function" ? ctor : null;
}

function canDetectQr(): boolean {
  return qrDetectorCtor() !== null;
}

function scanQrWithModal(
  app: obsidian.App,
): Promise<
  | { readonly kind: "scanned"; readonly raw: string }
  | { readonly kind: "cancelled" }
  | { readonly kind: "denied" }
  | { readonly kind: "unavailable" }
> {
  const Detector = qrDetectorCtor();
  if (Detector === null) return Promise.resolve({ kind: "unavailable" });
  return new Promise((resolve) => {
    let settled = false;
    let stream: MediaStream | null = null;
    let timer: number | null = null;
    const detector = new Detector({ formats: ["qr_code"] });

    const finish = (
      outcome:
        | { readonly kind: "scanned"; readonly raw: string }
        | { readonly kind: "cancelled" }
        | { readonly kind: "denied" }
        | { readonly kind: "unavailable" },
    ): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    const modal = new obsidian.Modal(app);
    modal.onOpen = (): void => {
      modal.titleEl.textContent = "Scan QR code";
      const box = activeDocument.createElement("div");
      box.setAttribute("class", "itsyncs-root itsyncs-qr-scan");
      modal.contentEl.appendChild(box);
      const hint = activeDocument.createElement("p");
      hint.textContent =
        "Point the camera at the QR code shown under Add a device on the admin page.";
      box.appendChild(hint);
      const video = activeDocument.createElement("video");
      video.setAttribute("class", "itsyncs-qr-video");
      video.muted = true;
      video.autoplay = true;
      video.playsInline = true;
      box.appendChild(video);

      const fileInput = activeDocument.createElement("input");
      fileInput.setAttribute("class", "itsyncs-qr-file");
      fileInput.type = "file";
      fileInput.accept = "image/*";
      fileInput.setAttribute("capture", "environment");
      box.appendChild(fileInput);
      fileInput.addEventListener("change", () => {
        const picked = fileInput.files?.[0];
        if (picked === undefined) return;
        void createImageBitmap(picked)
          .then(async (bitmap) => {
            try {
              const found = await detector.detect(bitmap);
              const raw = found.find(
                (item) => typeof item.rawValue === "string" && item.rawValue !== "",
              )?.rawValue;
              if (raw !== undefined) {
                finish({ kind: "scanned", raw });
                modal.close();
              } else {
                hint.textContent =
                  "No QR code was found in that image. Try another photo, or point the camera at the screen.";
              }
            } finally {
              bitmap.close();
            }
          })
          .catch(() => {
            hint.textContent = "That image could not be read. Try another photo.";
          });
      });

      const photoRow = new obsidian.Setting(modal.contentEl);
      photoRow.addButton((b) =>
        b.setButtonText("Choose an image instead").onClick(() => fileInput.click()),
      );
      const cancelRow = new obsidian.Setting(modal.contentEl);
      cancelRow.addButton((b) =>
        b.setButtonText("Cancel").onClick(() => {
          finish({ kind: "cancelled" });
          modal.close();
        }),
      );

      if (navigator.mediaDevices?.getUserMedia === undefined) {
        hint.textContent =
          "Live camera access is not available here. Choose an image of the QR code instead.";
        return;
      }
      void navigator.mediaDevices
        .getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false })
        .then(async (opened) => {
          if (settled) {
            for (const track of opened.getTracks()) track.stop();
            return;
          }
          stream = opened;
          video.srcObject = opened;
          await Promise.resolve(video.play?.()).catch(() => {});
          timer = window.setInterval(() => {
            if (settled || (typeof video.readyState === "number" && video.readyState < 2)) return;
            void detector
              .detect(video)
              .then((found) => {
                const raw = found.find(
                  (item) => typeof item.rawValue === "string" && item.rawValue !== "",
                )?.rawValue;
                if (raw !== undefined) {
                  finish({ kind: "scanned", raw });
                  modal.close();
                }
              })
              .catch(() => {});
          }, 180);
        })
        .catch((err: unknown) => {
          const name = err instanceof Error ? err.name : "";
          if (name === "NotAllowedError" || name === "SecurityError") {
            finish({ kind: "denied" });
            modal.close();
            return;
          }
          hint.textContent =
            "The camera could not be opened. You can still choose an image of the QR code below.";
        });
    };

    modal.onClose = (): void => {
      if (timer !== null) window.clearInterval(timer);
      timer = null;
      if (stream !== null) {
        for (const track of stream.getTracks()) track.stop();
        stream = null;
      }
      modal.contentEl.replaceChildren();
      finish({ kind: "cancelled" });
    };
    modal.open();
  });
}
