/**
 * Which file in Obsidian's settings folder belongs to which category, and how it is synced
 * (specs/009-settings-sync, parts 2 and 3). Pure: it looks at the path only.
 */
import type { MergeRule } from "./settings-merge.mjs";

/** The switches a person sees, one per category, per device. */
export type Category =
  | "main-settings"
  | "appearance"
  | "themes-and-snippets"
  | "hotkeys"
  | "core-plugins"
  | "plugin-list"
  | "plugins"
  | "plugin-settings";

/** Why a file is never synced. */
export type NeverReason =
  /** Open notes, panes and the window: they change every few seconds and differ per screen. */
  | "device-layout"
  /** This sync plugin's own folder: it holds this device's sign-in. */
  | "own-plugin"
  /** A conflict copy that another sync tool left behind. */
  | "other-sync-copy"
  /** A file inside a plugin's folder that is not its code or its settings, such as a cache. */
  | "plugin-other-file"
  /** A file ItSyncs does not know yet. It is listed, never guessed. */
  | "unknown";

export type FileRule =
  | { readonly sync: "keys"; readonly category: Category; readonly rule: MergeRule }
  | { readonly sync: "whole"; readonly category: Category }
  | { readonly sync: "never"; readonly reason: NeverReason };

export interface RuleContext {
  /** The id of this sync plugin, whose folder never syncs. */
  readonly ownPluginId: string;
  /** Plugins whose `data.json` the person allowed to sync. Every other plugin's settings stay. */
  readonly allowedPluginSettings: ReadonlySet<string>;
  /** Keys the person chose to keep on this device only, by file: `{"app.json": ["vimMode"]}`. */
  readonly pinnedKeys?: Readonly<Record<string, readonly string[]>>;
}

/** How Obsidian's own files are merged. */
const KNOWN: Readonly<Record<string, FileRule>> = {
  "app.json": { sync: "keys", category: "main-settings", rule: {} },
  "types.json": { sync: "keys", category: "main-settings", rule: { nested: { types: {} } } },
  "appearance.json": {
    sync: "keys",
    category: "appearance",
    rule: { setKeys: ["enabledCssSnippets"] },
  },
  "hotkeys.json": { sync: "keys", category: "hotkeys", rule: {} },
  "core-plugins.json": { sync: "keys", category: "core-plugins", rule: {} },
  "community-plugins.json": { sync: "keys", category: "plugin-list", rule: { rootIsSet: true } },
  "graph.json": {
    sync: "keys",
    category: "core-plugins",
    // Zoom and folded panels change whenever the graph is looked at. They stay on the device.
    rule: {
      localKeys: [
        "scale",
        "close",
        "collapse-filter",
        "collapse-color-groups",
        "collapse-display",
        "collapse-forces",
      ],
    },
  },
  "workspace.json": { sync: "never", reason: "device-layout" },
  "workspace-mobile.json": { sync: "never", reason: "device-layout" },
};

/** Settings files of core plugins: merged key by key, in the core plugin category. */
const CORE_PLUGIN_FILES = new Set([
  "backlink.json",
  "bookmarks.json",
  "canvas.json",
  "command-palette.json",
  "daily-notes.json",
  "file-recovery.json",
  "note-composer.json",
  "page-preview.json",
  "switcher.json",
  "templates.json",
  "workspaces.json",
  "zk-prefixer.json",
]);

const PLUGIN_CODE = new Set(["main.js", "manifest.json", "styles.css"]);

/** A conflict copy another tool made: Syncthing's `.sync-conflict-`, or a name with `(conflict`, or ` (1)`. */
function isOtherSyncCopy(name: string): boolean {
  return (
    name.includes(".sync-conflict-") ||
    /\((?:conflict|conflicted copy)[^)]*\)/i.test(name) ||
    / \(\d+\)\.[^.]+$/.test(name)
  );
}

function withPins(rule: FileRule, file: string, context: RuleContext): FileRule {
  const pins = context.pinnedKeys?.[file];
  if (rule.sync !== "keys" || pins === undefined || pins.length === 0) return rule;
  const localKeys = [...(rule.rule.localKeys ?? []), ...pins];
  return { ...rule, rule: { ...rule.rule, localKeys } };
}

/**
 * The rule for one path inside the settings folder, given without the folder's own name
 * (`plugins/dataview/data.json`, not `.obsidian/plugins/dataview/data.json`).
 */
export function fileRule(path: string, context: RuleContext): FileRule {
  const parts = path.split("/");
  const name = parts[parts.length - 1] ?? "";
  if (isOtherSyncCopy(name)) return { sync: "never", reason: "other-sync-copy" };

  if (parts.length === 1) {
    const known = KNOWN[name];
    if (known !== undefined) return withPins(known, name, context);
    if (CORE_PLUGIN_FILES.has(name)) {
      return withPins({ sync: "keys", category: "core-plugins", rule: {} }, name, context);
    }
    return { sync: "never", reason: "unknown" };
  }

  const top = parts[0];
  if (
    top === "themes" &&
    parts.length === 3 &&
    (name === "theme.css" || name === "manifest.json")
  ) {
    return { sync: "whole", category: "themes-and-snippets" };
  }
  if (top === "snippets" && parts.length === 2 && name.toLowerCase().endsWith(".css")) {
    return { sync: "whole", category: "themes-and-snippets" };
  }
  if (top === "plugins" && parts.length >= 3) {
    const id = parts[1] ?? "";
    if (id === context.ownPluginId) return { sync: "never", reason: "own-plugin" };
    if (parts.length === 3 && PLUGIN_CODE.has(name)) return { sync: "whole", category: "plugins" };
    if (parts.length === 3 && name === "data.json") {
      if (!context.allowedPluginSettings.has(id))
        return { sync: "never", reason: "plugin-other-file" };
      return withPins({ sync: "keys", category: "plugin-settings", rule: {} }, path, context);
    }
    return { sync: "never", reason: "plugin-other-file" };
  }
  return { sync: "never", reason: "unknown" };
}

/** The safest switches for a new device: what a person expects to follow them, nothing that runs code. */
export const DEFAULT_CATEGORIES: Readonly<Record<Category, boolean>> = {
  "main-settings": true,
  appearance: true,
  "themes-and-snippets": true,
  hotkeys: true,
  "core-plugins": true,
  "plugin-list": false,
  plugins: false,
  "plugin-settings": false,
};
