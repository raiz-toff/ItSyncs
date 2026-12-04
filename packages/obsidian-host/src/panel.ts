/**
 * The sync panel as a view of Obsidian's workspace: its header has the actions, the menu of the pane
 * has the rest, and its keys stand in its own scope. Also the ribbon, the status bar, the commands and
 * our icon.
 */
import {
  type Action,
  type Closing,
  DEVICE_COMMANDS,
  h,
  type LiveView,
  LOGO_ICON,
  logoShapes,
  nextRow,
  PANEL_SHORTCUTS,
  PANEL_VIEW,
  type PanelVm,
  panelMenu,
  panelView,
  pauseSwitchView,
  ribbonName,
  SAFETY_COMMANDS,
  ShortcutReader,
  type StatusVm,
  statusBarView,
} from "@obsidockd/ui";
import type { DomNode, Haptics, ItemView, KeyEvent, Menu, Plugin, Scope } from "./api.js";
import { type HostOptions, type ObsidianUi, ownView } from "./native.js";

/** Adds the mark to Obsidian's icons. Its drawing is 100 units wide, as `addIcon` wants. */
export function addLogo(options: Pick<HostOptions, "api">): void {
  const paths = logoShapes()
    .map((d) => `<path transform="scale(5.5556)" fill="currentColor" stroke="none" d="${d}"/>`)
    .join("");
  options.api.addIcon(LOGO_ICON, paths);
}

export interface PanelHost {
  readonly options: HostOptions;
  readonly ui: ObsidianUi;
  /** What the panel shows now. */
  readonly panel: () => PanelVm;
  readonly shortcutsOn: () => boolean;
  /** The lines of the panel a key can go to, and the one with the focus. */
  readonly rows: (view: ItemView) => readonly { focus(): void }[];
  readonly focused: () => unknown;
  /** Wires the menu of a line to a right click and a long press. */
  readonly onRowMenu?: (view: ItemView) => void;
}

export interface OpenPanel extends ItemView {
  /** Shows what the panel is now. */
  refresh(): void;
}

/** The class of the view, made from Obsidian's own `ItemView`. */
export function panelClass(host: PanelHost): new (leaf: unknown) => OpenPanel {
  const { options, ui } = host;
  return class extends options.api.ItemView implements OpenPanel {
    #view: LiveView | null = null;
    override icon = PANEL_VIEW.icon;

    override getViewType(): string {
      return PANEL_VIEW.type;
    }

    override getDisplayText(): string {
      return PANEL_VIEW.title;
    }

    override async onOpen(): Promise<void> {
      for (const a of PANEL_VIEW.actions) {
        this.addAction(a.icon, a.label, () => options.onAction(a.action, {}));
      }
      this.scope = this.#keys();
      this.#view = ownView(options, this.contentEl, panelView(host.panel()));
      host.onRowMenu?.(this);
    }

    override async onClose(): Promise<void> {
      this.#view?.stop();
      this.#view = null;
      this.contentEl.replaceChildren();
    }

    override onPaneMenu(menu: Menu, source: string): void {
      super.onPaneMenu(menu, source);
      ui.fill(menu, panelMenu());
    }

    refresh(): void {
      this.#view?.update(panelView(host.panel()));
    }

    /** Keys work while the panel has the focus, and no other time. */
    #keys(): Scope {
      const scope = new options.api.Scope(options.app.scope);
      const reader = new ShortcutReader(PANEL_SHORTCUTS);
      const read = (event: KeyEvent): false | undefined => {
        if (!host.shortcutsOn()) return undefined;
        const action = reader.read(event);
        if (action === null) return undefined;
        this.#act(action);
        return false;
      };
      for (const { keys } of PANEL_SHORTCUTS) scope.register([], keys, read);
      return scope;
    }

    #act(action: Action): void {
      if (action.kind !== "next-row" && action.kind !== "previous-row") {
        options.onAction(action, {});
        return;
      }
      const rows = host.rows(this);
      const at = rows.indexOf(host.focused() as { focus(): void });
      const to = nextRow(at, action.kind === "next-row" ? 1 : -1, rows.length);
      if (to !== null) rows[to]?.focus();
    }
  };
}

/** The panel, the ribbon, the status bar and the commands of the plugin. */
export function addToObsidian(plugin: Plugin, host: PanelHost) {
  const { options } = host;
  addLogo(options);
  const View = panelClass(host);
  plugin.registerView(PANEL_VIEW.type, (leaf) => new View(leaf));
  for (const command of [...DEVICE_COMMANDS, ...SAFETY_COMMANDS]) {
    plugin.addCommand({
      id: command.action.kind,
      name: command.name,
      callback: () => options.onAction(command.action, {}),
    });
  }
  const open = (): void => options.onAction({ kind: "open-panel" }, {});
  const ribbon = plugin.addRibbonIcon(LOGO_ICON, PANEL_VIEW.title, open);
  // Obsidian has no status bar for plugins on a phone.
  const bar: { element: DomNode; view: LiveView } | null = options.api.Platform.isMobile
    ? null
    : (() => {
        const element = plugin.addStatusBarItem();
        return { element, view: ownView(options, element, statusBarView(host.panel().status)) };
      })();
  // The pause switch is an item of its own, made when there is first a sync to pause.
  let pause: LiveView | null = null;
  const pauseTree = (paused: boolean | null) =>
    h("span", { class: "itsyncs-pause" }, paused === null ? null : pauseSwitchView(paused));
  return {
    /** Shows a new status in the ribbon's name and the status bar. */
    status(vm: StatusVm, appName: string): void {
      ribbon.setAttribute("aria-label", ribbonName(vm, appName));
      bar?.view.update(statusBarView(vm));
    },
    /** Shows the pause switch beside the status. Null: there is no sync to pause, so no switch. */
    pause(paused: boolean | null): void {
      if (bar === null) return;
      if (pause !== null) pause.update(pauseTree(paused));
      else if (paused !== null) {
        pause = ownView(options, plugin.addStatusBarItem(), pauseTree(paused));
      }
    },
  };
}

/** A short tap on a phone, where it has one. Never a sound. */
export function tapFor(closing: Closing, haptics: Haptics): void {
  if (!closing.taps) return;
  if (haptics.impact !== undefined) haptics.impact({ style: "LIGHT" });
  else haptics.vibrate?.(8);
}
