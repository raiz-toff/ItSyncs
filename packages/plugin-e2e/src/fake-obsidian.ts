/**
 * A fake of Obsidian's module, as far as the plugin calls it, over the host's fake vault. What the
 * person would see is written down, and what the person would press can be pressed by its name.
 *
 * It is a fake: it says nothing about how the real Obsidian behaves.
 */
import type { FakeEditor, FakeVaultIo } from "@obsidockd/plugin-host/testing";
import { FakeNode } from "./nodes.js";

export interface FakeButton {
  readonly label: string;
  readonly off: boolean;
  readonly press: () => void;
}

export interface FakeRow {
  readonly parent: FakeNode;
  name: string;
  description: string;
  readonly buttons: { label: string; off: boolean; press: () => void }[];
  toggle: { on: boolean; change: (on: boolean) => void } | null;
  text: { value: string; change: (text: string) => void } | null;
}

/** What one run of the app shows. */
export class Screen {
  readonly rows: FakeRow[] = [];
  readonly notices: string[] = [];
  readonly modals: { title: FakeNode; content: FakeNode; open: boolean; close(): void }[] = [];
  readonly menus: { label: string; press: () => void }[][] = [];
  /** Obsidian's lists to choose from, as they were opened. */
  readonly suggests: {
    readonly placeholder: string;
    readonly items: (query: string) => string[];
    readonly choose: (item: string) => void;
  }[] = [];
  readonly commands = new Map<string, () => void>();
  readonly icons = new Map<string, string>();
  readonly tabs: { containerEl: FakeNode; display(): void }[] = [];
  readonly protocolHandlers = new Map<string, (params: Record<string, string>) => void>();
  readonly views = new Map<string, (leaf: unknown) => unknown>();
  readonly leaves: { type: string; view: { contentEl: FakeNode; onOpen(): Promise<void> } }[] = [];
  /** The first item of the status bar: the status. */
  statusBar: FakeNode | null = null;
  /** Every item of the status bar, in the order it was added. */
  readonly statusBars: FakeNode[] = [];
  /** The file the person looks at, as Obsidian's active view. */
  activePath: string | null = null;
  ribbon: FakeNode | null = null;
  clipboard = "";
  /** The addresses the plugin opened in the browser. */
  readonly opened: string[] = [];

  get modal() {
    return this.modals.findLast((modal) => modal.open) ?? null;
  }

  #live(): FakeRow[] {
    const modal = this.modal;
    return modal === null
      ? []
      : this.rows.filter((row) => row.parent === modal.content && !this.#stale.has(row));
  }

  readonly #stale = new Set<FakeRow>();

  /** A container that was emptied no longer has the rows drawn in it before. */
  emptied(node: FakeNode): void {
    for (const row of this.rows) if (row.parent === node) this.#stale.add(row);
  }

  /** Presses the first control of an item of the status bar, as a click on it does. */
  pressStatusBar(item: number): void {
    const find = (node: FakeNode): FakeNode | null => {
      if ((node.listeners.get("click")?.length ?? 0) > 0) return node;
      for (const child of node.children) {
        const found = find(child);
        if (found !== null) return found;
      }
      return null;
    };
    const bar = this.statusBars[item];
    const control = bar === undefined ? null : find(bar);
    if (control === null) throw new Error(`no control in item ${item} of the status bar`);
    for (const run of control.listeners.get("click") ?? []) run({ preventDefault: () => {} });
  }

  /** Presses the newest button of this label, wherever it is drawn: in a notice, for one. */
  pressNewest(label: string): void {
    const found = this.rows.flatMap((row) => row.buttons).findLast((each) => each.label === label);
    if (found === undefined || found.off) throw new Error(`no button "${label}" to press`);
    found.press();
  }

  button(label: string): FakeButton {
    const found = this.#live()
      .flatMap((row) => row.buttons)
      .find((button) => button.label === label);
    if (found === undefined) throw new Error(`no button "${label}" in ${this.describe()}`);
    return found;
  }

  press(label: string): void {
    const button = this.button(label);
    if (button.off) throw new Error(`the button "${label}" is off`);
    button.press();
  }

  type(label: string, text: string): void {
    const row = this.#live().find((each) => each.name === label);
    if (row?.text == null) throw new Error(`no field "${label}" in ${this.describe()}`);
    row.text.change(text);
  }

  toggle(part: string): void {
    const row = this.#live().find((each) => each.toggle !== null && each.name.includes(part));
    if (row?.toggle == null) throw new Error(`no switch "${part}" in ${this.describe()}`);
    row.toggle.change(!row.toggle.on);
  }

  /** The newest row of this name that is still drawn, in a dialog or in the settings. */
  row(name: string): FakeRow {
    const found = this.rows.findLast((row) => row.name === name && !this.#stale.has(row));
    if (found === undefined) throw new Error(`no row "${name}"`);
    return found;
  }

  /** Presses a button of a row of the settings, by the row's name and the button's label. */
  pressInRow(name: string, label: string): void {
    const button = this.row(name).buttons.find((each) => each.label === label);
    if (button === undefined || button.off) throw new Error(`no button "${label}" in "${name}"`);
    button.press();
  }

  describe(): string {
    const modal = this.modal;
    if (modal === null) return "no dialog";
    const rows = this.#live().map((row) => [
      row.name,
      row.description,
      ...row.buttons.map((button) => button.label),
    ]);
    return JSON.stringify([modal.title.textContent, modal.content.textContent, rows]);
  }
}

/** Follows `replaceChildren`, so a dialog drawn again has only its new rows. */
class Container extends FakeNode {
  readonly #screen: Screen;
  constructor(tag: string, screen: Screen) {
    super(tag);
    this.#screen = screen;
  }
  override replaceChildren(): void {
    this.#screen.emptied(this);
    super.replaceChildren();
  }
}

export interface FakeObsidianOptions {
  readonly io: FakeVaultIo;
  readonly screen: Screen;
  readonly phone: boolean;
  readonly storage: { get(key: string): unknown; set(key: string, value: unknown): void };
  readonly request: (wanted: {
    url: string;
    method: string;
    contentType: string;
    headers: Record<string, string>;
    body: string;
  }) => Promise<{ status: number; text: string }>;
  /** The vault's own folder, as the platform would name it. Absent: a plain folder of a home. */
  readonly folder?: string;
  /** The folder of Obsidian's settings. Absent: `.obsidian`. */
  readonly settingsFolder?: string;
}

export interface FakeObsidian {
  /** What waits for the layout. */
  readonly ready: (() => void)[];
  readonly app: object;
  readonly module: object;
}

const buffer = (bytes: Uint8Array): ArrayBuffer => Uint8Array.from(bytes).buffer as ArrayBuffer;
const decoder = new TextDecoder();

export function fakeObsidian({
  io,
  screen,
  phone,
  storage,
  request,
  folder = "/home/tester/Vaults/Test vault",
  settingsFolder = ".obsidian",
}: FakeObsidianOptions): FakeObsidian {
  /** The adapter of a computer. */
  class FileSystemAdapter {
    getBasePath(): string {
      return folder;
    }
  }
  /** The adapter of a phone, which names the folder as an address. */
  class CapacitorAdapter {
    getFullPath(path: string): string {
      return `file://${encodeURI(folder)}${path === "" ? "" : `/${path}`}`;
    }
  }
  class TAbstractFile {
    path = "";
  }
  class TFile extends TAbstractFile {
    stat = { ctime: 0, mtime: 0, size: 0 };
  }
  class TFolder extends TAbstractFile {
    isRoot(): boolean {
      return this.path === "/";
    }
  }
  class View {
    readonly contentEl = new Container("div", screen);
  }
  class ItemView extends View {
    scope: unknown = null;
    icon = "";
    addAction(): void {}
    getViewType(): string {
      return "";
    }
    onPaneMenu(): void {}
    async onOpen(): Promise<void> {}
    async onClose(): Promise<void> {}
  }
  class TextFileView extends View {
    file: TFile | null = null;
  }
  class MarkdownView extends TextFileView {
    readonly #open: FakeEditor;
    readonly editor: { getValue(): string; setValue(text: string): void };
    constructor(open: FakeEditor) {
      super();
      this.#open = open;
      this.file = fileAt(open.path);
      this.editor = { getValue: () => open.getValue(), setValue: (text) => open.setValue(text) };
    }
    getMode(): "source" | "preview" {
      return this.#open.mode === "source" ? "source" : "preview";
    }
    save(): Promise<void> {
      return this.#open.save();
    }
  }

  const files = new Map<string, TFile>();
  const fileAt = (path: string): TFile | null => {
    const found = io.getFile(path);
    if (found === null) return null;
    const file = files.get(path) ?? new TFile();
    file.path = found.path;
    file.stat = { ...found.stat };
    files.set(path, file);
    return file;
  };
  const folderAt = (path: string): TFolder => Object.assign(new TFolder(), { path });
  const list = async (path: string) => {
    const root = path === "/" || path === "";
    if (!root) return io.adapter.list(path);
    const top = (paths: readonly string[]): string[] => paths.filter((each) => !each.includes("/"));
    return {
      files: top(io.getFiles().map((file) => file.path)),
      folders: top(io.getFolders()),
    };
  };
  const adapter = Object.assign(phone ? new CapacitorAdapter() : new FileSystemAdapter(), {
    exists: (path: string, sensitive?: boolean) => io.adapter.exists(path, sensitive === true),
    stat: (path: string) => io.adapter.stat(path),
    list,
    read: async (path: string) => decoder.decode(await io.adapter.readBinary(path)),
    readBinary: async (path: string) => buffer(await io.adapter.readBinary(path)),
    writeBinary: (path: string, data: ArrayBuffer) =>
      io.adapter.writeBinary(path, new Uint8Array(data)),
    rename: (path: string, to: string) => io.adapter.rename(path, to),
    remove: (path: string) => io.adapter.remove(path),
    mkdir: (path: string) => io.adapter.mkdir(path),
    trashSystem: async (path: string) => {
      await io.adapter.trash(path, true);
      return true;
    },
    trashLocal: (path: string) => io.adapter.trash(path, false),
  });
  type Handler = (file: TAbstractFile, oldPath?: string) => unknown;
  const handlers = new Map<object, { name: string; run: Handler }>();
  io.subscribe((event) => {
    const path = event.kind === "rename" ? event.toPath : event.path;
    const file = event.folder
      ? folderAt(path)
      : (fileAt(path) ??
        Object.assign(new TFile(), { path, stat: { ctime: 0, mtime: event.mtime, size: 0 } }));
    for (const { name, run } of [...handlers.values()]) {
      if (name === event.kind) run(file, event.path);
    }
  });
  const vault = {
    adapter,
    configDir: settingsFolder,
    getName: () => "Test vault",
    getFiles: () => io.getFiles().map((file) => fileAt(file.path) as TFile),
    getAllLoadedFiles: () => [
      folderAt("/"),
      ...io.getFolders().map(folderAt),
      ...io.getFiles().map((file) => fileAt(file.path) as TFile),
    ],
    getFileByPath: fileAt,
    readBinary: async (file: TFile) => buffer(await io.readBinary(file.path)),
    process: async (file: TFile, change: (text: string) => string) => {
      await io.processText(file.path, change);
      return "";
    },
    createBinary: async (path: string, data: ArrayBuffer) => {
      await io.createBinary(path, new Uint8Array(data));
      return fileAt(path);
    },
    createFolder: async (path: string) => {
      await io.createFolder(path);
      return folderAt(path);
    },
    rename: (file: TAbstractFile, to: string) => io.rename(file.path, to),
    trash: (file: TAbstractFile, system: boolean) => io.trash(file.path, system),
    on: (name: string, run: Handler) => {
      const ref = {};
      handlers.set(ref, { name, run });
      return ref;
    },
    offref: (ref: object) => void handlers.delete(ref),
  };
  const ready: (() => void)[] = [];
  const workspace = {
    onLayoutReady: (run: () => void) => void ready.push(run),
    iterateAllLeaves: (run: (leaf: { view: object }) => unknown) => {
      for (const { path } of io.getFiles()) {
        for (const open of io.openViews(path)) run({ view: new MarkdownView(open) });
      }
      for (const leaf of screen.leaves) run(leaf);
    },
    getLeavesOfType: (type: string) => screen.leaves.filter((leaf) => leaf.type === type),
    getRightLeaf: () => ({
      setViewState: async ({ type }: { type: string }) => {
        const view = screen.views.get(type)?.({}) as (typeof screen.leaves)[number]["view"];
        screen.leaves.push({ type, view });
        await view.onOpen();
      },
    }),
    revealLeaf: async () => {},
    getActiveFile: () =>
      screen.activePath === null
        ? null
        : (fileAt(screen.activePath) ?? { path: screen.activePath }),
    getLeaf: () => ({ openFile: async () => {} }),
  };
  const app = {
    vault,
    workspace,
    scope: {},
    loadLocalStorage: (key: string) => storage.get(key),
    saveLocalStorage: (key: string, value: unknown) => storage.set(key, value),
  };

  class Plugin {
    readonly app = app;
    readonly manifest: { id: string; version: string };
    readonly #cleanups: (() => void)[] = [];
    constructor(_app: unknown, manifest: { id: string; version: string }) {
      this.manifest = manifest;
    }
    addCommand(command: { id: string; callback: () => void }): void {
      screen.commands.set(command.id, command.callback);
    }
    addRibbonIcon(): FakeNode {
      screen.ribbon = new FakeNode("div");
      return screen.ribbon;
    }
    addStatusBarItem(): FakeNode {
      const item = new FakeNode("div");
      screen.statusBars.push(item);
      screen.statusBar ??= item;
      return item;
    }
    registerView(type: string, create: (leaf: unknown) => unknown): void {
      screen.views.set(type, create);
    }
    addSettingTab(tab: { containerEl: FakeNode; display(): void }): void {
      screen.tabs.push(tab);
    }
    registerObsidianProtocolHandler(
      action: string,
      run: (params: Record<string, string>) => void,
    ): void {
      screen.protocolHandlers.set(action, run);
    }
    registerDomEvent(
      target: { addEventListener(type: string, run: (event: unknown) => void): void },
      type: string,
      run: (event: unknown) => void,
    ): void {
      target.addEventListener(type, run);
    }
    onload(): unknown {
      return undefined;
    }
    onunload(): void {}
    /** Obsidian calls this, and then what was registered is taken back. */
    unload(): void {
      this.onunload();
      for (const each of this.#cleanups) each();
    }
  }

  class PluginSettingTab {
    readonly containerEl = new Container("div", screen);
    display(): void {}
    hide(): void {
      this.containerEl.replaceChildren();
    }
  }

  class Setting {
    readonly #row: FakeRow;
    constructor(parent: FakeNode) {
      this.#row = { parent, name: "", description: "", buttons: [], toggle: null, text: null };
      screen.rows.push(this.#row);
    }
    setName(name: string): this {
      this.#row.name = name;
      return this;
    }
    setDesc(description: string | FakeNode): this {
      this.#row.description =
        typeof description === "string" ? description : description.textContent;
      return this;
    }
    setHeading(): this {
      return this;
    }
    addButton(build: (component: unknown) => unknown): this {
      const button = { label: "", off: false, press: (): void => {} };
      this.#row.buttons.push(button);
      const component = {
        buttonEl: new FakeNode("button"),
        setButtonText: (label: string) => Object.assign(button, { label }) && component,
        setCta: () => component,
        setWarning: () => component,
        setDisabled: (off: boolean) => Object.assign(button, { off }) && component,
        setTooltip: () => component,
        setClass: () => component,
        onClick: (press: () => void) => Object.assign(button, { press }) && component,
      };
      build(component);
      return this;
    }
    addToggle(build: (component: unknown) => unknown): this {
      const toggle = { on: false, change: (): void => {} };
      this.#row.toggle = toggle;
      const component = {
        setValue: (on: boolean) => Object.assign(toggle, { on }) && component,
        onChange: (change: (on: boolean) => void) => Object.assign(toggle, { change }) && component,
      };
      build(component);
      return this;
    }
    addText(build: (component: unknown) => unknown): this {
      const text = { value: "", change: (): void => {} };
      this.#row.text = text;
      const component = {
        inputEl: new FakeNode("input"),
        setValue: (value: string) => Object.assign(text, { value }) && component,
        onChange: (change: (value: string) => void) => Object.assign(text, { change }) && component,
      };
      build(component);
      return this;
    }
  }

  class Modal {
    readonly titleEl = new FakeNode("div");
    readonly contentEl = new Container("div", screen);
    readonly modalEl = new FakeNode("div");
    readonly scope = {};
    onOpen = (): void => {};
    onClose = (): void => {};
    readonly #shown = {
      title: this.titleEl,
      content: this.contentEl,
      open: false,
      close: () => this.close(),
    };
    open(): void {
      screen.modals.push(this.#shown);
      this.#shown.open = true;
      this.onOpen();
    }
    close(): void {
      this.#shown.open = false;
      this.onClose();
    }
  }

  class Notice {
    readonly noticeEl = new FakeNode("div");
    constructor(text: string | FakeNode) {
      screen.notices.push(typeof text === "string" ? text : text.textContent);
    }
    hide(): void {}
  }

  class Menu {
    readonly #items: { label: string; press: () => void }[] = [];
    constructor() {
      screen.menus.push(this.#items);
    }
    addItem(build: (item: unknown) => unknown): this {
      const item = { label: "", press: (): void => {} };
      this.#items.push(item);
      const component = {
        setTitle: (label: string) => Object.assign(item, { label }) && component,
        setIcon: () => component,
        setDisabled: () => component,
        setWarning: () => component,
        setSection: () => component,
        onClick: (press: () => void) => Object.assign(item, { press }) && component,
      };
      build(component);
      return this;
    }
    showAtMouseEvent(): this {
      return this;
    }
  }

  class SuggestModal {
    #placeholder = "";
    getSuggestions: (query: string) => string[] = () => [];
    onChooseSuggestion: (item: string) => void = () => {};
    renderSuggestion(): void {}
    setPlaceholder(text: string): void {
      this.#placeholder = text;
    }
    open(): void {
      screen.suggests.push({
        placeholder: this.#placeholder,
        items: (query) => this.getSuggestions(query),
        choose: (item) => this.onChooseSuggestion(item),
      });
    }
  }

  class Scope {
    register(): void {}
  }

  return {
    ready,
    app,
    module: {
      apiVersion: "0.0.0-fake",
      getLanguage: () => "en",
      Platform: {
        isMobile: phone,
        isMobileApp: phone,
        isDesktopApp: !phone,
        isIosApp: false,
        isAndroidApp: phone,
        isMacOS: false,
        isWin: false,
        isLinux: !phone,
      },
      FileSystemAdapter,
      CapacitorAdapter,
      TAbstractFile,
      TFile,
      TFolder,
      View,
      ItemView,
      TextFileView,
      MarkdownView,
      Plugin,
      PluginSettingTab,
      Setting,
      Modal,
      Notice,
      Menu,
      SuggestModal,
      Scope,
      requestUrl: request,
      setIcon: () => {},
      addIcon: (name: string, svg: string) => void screen.icons.set(name, svg),
    },
  };
}
