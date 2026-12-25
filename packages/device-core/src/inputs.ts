/** The device machine's inputs (machine-interface section 5.1). */
import type {
  CapabilitiesResponse,
  FileId,
  HeldItemChoice,
  Hint,
  LocalFileInfo,
  MissingItemChoice,
  Response,
  VaultEvent,
  VaultPath,
} from "@obsidockd/protocol";
import type { DeviceEffectResult, DeviceTimerPurpose } from "./effects.js";

export const APP_STATES = [
  "returned-to-app",
  "background",
  "suspended",
  "resumed",
  "network-regained",
] as const;
export type AppState = (typeof APP_STATES)[number];

export type UserChoice =
  | { readonly item: "held"; readonly path: VaultPath; readonly choice: HeldItemChoice }
  | { readonly item: "all-held"; readonly choice: HeldItemChoice }
  | { readonly item: "missing"; readonly file: FileId; readonly choice: MissingItemChoice }
  /** A `kept-copy` item: the untouched local copy of a file the server deleted (`KeptCopy`). */
  | { readonly item: "kept-copy"; readonly path: VaultPath; readonly choice: "keep" | "send" }
  /** Drops unsent local queue items and reconcile offers under a newly excluded folder. */
  | {
      readonly item: "excluded-folder";
      readonly folder: VaultPath;
      readonly choice: "drop-unsent";
    };

export type DeviceInput =
  | { readonly kind: "start" }
  | { readonly kind: "effect-result"; readonly id: number; readonly result: DeviceEffectResult }
  | { readonly kind: "response"; readonly response: Response }
  | { readonly kind: "connection-lost" }
  /** The server's answer to a capabilities request (FR-094). */
  | { readonly kind: "capabilities"; readonly capabilities: CapabilitiesResponse }
  | { readonly kind: "hint"; readonly hint: Hint }
  | { readonly kind: "vault-event"; readonly event: VaultEvent }
  | { readonly kind: "scan-result"; readonly files: readonly LocalFileInfo[] }
  | { readonly kind: "app-state"; readonly state: AppState }
  | { readonly kind: "selective-sync-changed" }
  | { readonly kind: "user-choice"; readonly choice: UserChoice }
  | {
      readonly kind: "timer";
      readonly purpose: DeviceTimerPurpose;
      /**
       * For a `reply` timer, the ID of the `send`, `transfer` or `send-capabilities` that started
       * it (FR-145).
       */
      readonly effect?: number;
    };

export type DeviceInputKind = DeviceInput["kind"];
