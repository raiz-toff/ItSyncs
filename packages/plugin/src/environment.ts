/** Everything the plugin takes from Obsidian and the browser. `obsidian/main.ts` fills it in. */
import type {
  DomNode,
  Haptics,
  HostDocument,
  ItemView,
  ObsidianApi,
  Plugin,
} from "@obsidockd/obsidian-host";
import type { HostPlatform, RequestUrlLike, SocketFactory, VaultIo } from "@obsidockd/plugin-host";
import type { IdbFactory, LockManagerLike, StorageManagerLike } from "@obsidockd/plugin-store";
import type { FileLike, LocalStorageLike, VaultLike } from "./api.js";
import type { VaultGate } from "./guard.js";

export interface PluginEnvironment {
  readonly pluginVersion: string;
  readonly appVersion: string;
  readonly platform: HostPlatform;
  readonly phone: boolean;
  readonly vault: VaultLike;
  /**
   * The vault's own folder as the platform names it (`FileSystemAdapter.getBasePath`), or null where
   * Obsidian does not tell it. Only its text is used: nothing outside the vault is read.
   */
  readonly vaultFolder?: string | null;
  /** The folder of Obsidian's settings in this vault (`Vault.configDir`). Absent: `.obsidian`. */
  readonly settingsFolder?: string;
  /** The vault as the host wants it, with the guard in front. */
  vaultIo(guard: VaultGate): VaultIo;
  readonly storage: LocalStorageLike;

  // The network.
  readonly request: RequestUrlLike;
  readonly socket: SocketFactory;
  online(): boolean;

  // The browser.
  readonly indexedDB: IdbFactory | null;
  readonly locks: LockManagerLike | null;
  readonly storageManager: StorageManagerLike | null;
  digest(algorithm: "SHA-256", bytes: Uint8Array): PromiseLike<ArrayBuffer>;
  fill(bytes: Uint8Array): void;
  nowMs(): number;
  monotonicMs(): number;
  offsetMinutes(): number;
  /** The language of the app as a BCP 47 tag, so dates follow the person's own order. */
  locale?(): string;
  setTimer(run: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  every(milliseconds: number, run: () => void): () => void;
  copy(text: string): Promise<void>;
  /** Changes a note's text in one step, from the text it has at that moment (Obsidian's own way). */
  changeNote(file: FileLike, change: (text: string) => string): Promise<void>;
}

/** The part of Obsidian's interface the plugin uses, beside its controls. */
export interface InterfaceEnvironment {
  readonly api: ObsidianApi;
  readonly plugin: Plugin;
  readonly doc: HostDocument;
  readonly haptics: Haptics;
  frame(run: () => void): void;
  onResize?(element: unknown, listener: () => void): () => void;
  lessMotion(): boolean;
  /** A key was pressed in a note a moment ago. */
  typing(): boolean;
  openPanel(): Promise<void>;
  /** Every open view of the panel. */
  panels(): readonly (ItemView & { refresh?(): void })[];
  rows(view: ItemView): readonly { focus(): void }[];
  focused(): unknown;
  /** Calls back for a right click or a long press on a line with a key. */
  onRowMenu(view: ItemView, run: (key: string, event: unknown) => void): void;
  openFile(file: FileLike): Promise<void>;
  /** Opens an address in the platform's browser. */
  openAddress(address: string): void;
  openSettings(): void;
  /** The path of the file in the active view, or null. */
  activePath(): string | null;
  /** The paths of the files open in a view of Obsidian now. */
  openPaths(): readonly string[];
  /** Scans a QR code with the device's camera or an image, when the platform supports it. */
  scanQr?(): Promise<
    | { readonly kind: "scanned"; readonly raw: string }
    | { readonly kind: "cancelled" }
    | { readonly kind: "denied" }
    | { readonly kind: "unavailable" }
  >;
}

export type { DomNode };
