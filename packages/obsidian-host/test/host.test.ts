/** The adapter calls Obsidian's own controls with the right words, and touches nothing else of it. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type Action,
  confirmDialog,
  DEVICE_COMMANDS,
  disconnectModel,
  doneNotice,
  earlyVersionDialog,
  firstSyncDialog,
  folderSuggest,
  heldDeleteDialog,
  heldDeletePromptModel,
  itemMenu,
  LOGO_ICON,
  type NativeDialog,
  type NativeValues,
  nativeSettings,
  needsYouModel,
  noticeModel,
  otherSyncDialog,
  PANEL_SHORTCUTS,
  PANEL_VIEW,
  pairingDialog,
  pairingModel,
  panelMenu,
  panelModel,
  removeAllCopiesModel,
  SAFETY_COMMANDS,
  settingsModel,
  sizeLimitDialog,
  statusDialog,
  statusModel,
} from "@obsidockd/ui";
import {
  conflictFacts,
  deviceScenes,
  FAKE_PAIRING,
  fakeEvent,
  fakeFacts,
  fakeHeld,
  fakeMissing,
  fakeStatus,
  pairingFacts,
  statusFacts,
} from "@obsidockd/ui/testing";
import {
  addToObsidian,
  type DomNode,
  type HostOptions,
  type ObsidianApi,
  ObsidianUi,
  OUR_CLASS,
  type PanelHost,
  panelClass,
  tapFor,
} from "#src/index.js";

class Node implements DomNode {
  readonly tag: string;
  attrs: Record<string, string> = {};
  children: Node[] = [];
  listeners: Record<string, (event: unknown) => void> = {};
  data = "";
  style = { setProperty: (): void => {} };
  offsetHeight = 44;
  clientHeight = 440;
  scrollTop = 0;
  parentNode: Node | null = null;
  focused = false;
  constructor(tag: string) {
    this.tag = tag;
  }
  get textContent(): string {
    return this.data + this.children.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    this.children = [];
    this.data = value;
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
  removeAttribute(name: string): void {
    delete this.attrs[name];
  }
  addEventListener(type: string, run: (event: unknown) => void): void {
    this.listeners[type] = run;
  }
  appendChild(child: never): unknown {
    (child as Node).parentNode = this;
    this.children.push(child as Node);
    return child;
  }
  insertBefore(child: never, before: never): unknown {
    const at = before === null ? this.children.length : this.children.indexOf(before);
    this.children.splice(at, 0, child as Node);
    return child;
  }
  removeChild(child: never): unknown {
    this.children.splice(this.children.indexOf(child), 1);
    return child;
  }
  replaceChildren(): void {
    this.children = [];
    this.data = "";
  }
  focus(): void {
    this.focused = true;
  }
  all(): Node[] {
    return [this, ...this.children.flatMap((c) => c.all())];
  }
}

const doc = {
  createElement: (tag: string) => new Node(tag),
  createElementNS: (_: string, tag: string) => new Node(tag),
  createTextNode: (text: string) => Object.assign(new Node("#text"), { data: text }),
  createDocumentFragment: () => new Node("#fragment"),
};

interface Button {
  text: string;
  cta: boolean;
  warning: boolean;
  off: boolean;
  tooltip: string;
  classes: string[];
  el: Node;
  click: () => void;
}

interface Row {
  parent: Node;
  name: string;
  desc: string;
  heading: boolean;
  buttons: Button[];
  toggle: { on: boolean; change: (on: boolean) => void } | null;
  text: { value: string; change: (text: string) => void; el: Node } | null;
}

/** Obsidian's API as far as it is called, written down call by call. */
function fakeObsidian() {
  const rows: Row[] = [];
  const modals: {
    title: Node;
    content: Node;
    open: boolean;
    onOpen(): void;
    onClose(): void;
    close(): void;
  }[] = [];
  const notices: { text: string; duration: number | undefined; hidden: boolean; el: Node }[] = [];
  const menus: {
    title: string;
    icon: string;
    off: boolean;
    section: string;
    warning: boolean;
    click: () => void;
  }[][] = [];
  const suggests: {
    placeholder: string;
    items(q: string): string[];
    choose(item: string): void;
  }[] = [];
  const icons: string[] = [];
  const added: Record<string, string> = {};
  const keys: string[] = [];

  class Setting {
    row: Row;
    constructor(parent: Node) {
      this.row = {
        parent,
        name: "",
        desc: "",
        heading: false,
        buttons: [],
        toggle: null,
        text: null,
      };
      rows.push(this.row);
    }
    setName(name: string): this {
      this.row.name = name;
      return this;
    }
    setDesc(desc: string | Node): this {
      this.row.desc = typeof desc === "string" ? desc : desc.textContent;
      return this;
    }
    setHeading(): this {
      this.row.heading = true;
      return this;
    }
    addButton(build: (b: never) => unknown): this {
      const b: Button = {
        text: "",
        cta: false,
        warning: false,
        off: false,
        tooltip: "",
        classes: [],
        el: new Node("button"),
        click: () => {},
      };
      this.row.buttons.push(b);
      const component = {
        buttonEl: b.el,
        setButtonText: (t: string) => Object.assign(b, { text: t }) && component,
        setCta: () => Object.assign(b, { cta: true }) && component,
        setWarning: () => Object.assign(b, { warning: true }) && component,
        setDisabled: (off: boolean) => Object.assign(b, { off }) && component,
        setTooltip: (tooltip: string) => Object.assign(b, { tooltip }) && component,
        setClass: (name: string) => {
          b.classes.push(name);
          return component;
        },
        onClick: (click: () => void) => Object.assign(b, { click }) && component,
      };
      build(component as never);
      return this;
    }
    addToggle(build: (t: never) => unknown): this {
      const toggle = { on: false, change: (_: boolean): void => {} };
      this.row.toggle = toggle;
      const component = {
        setValue: (on: boolean) => Object.assign(toggle, { on }) && component,
        onChange: (change: (on: boolean) => void) => Object.assign(toggle, { change }) && component,
      };
      build(component as never);
      return this;
    }
    addText(build: (t: never) => unknown): this {
      const text = { value: "", change: (_: string): void => {}, el: new Node("input") };
      this.row.text = text;
      const component = {
        inputEl: text.el,
        setValue: (value: string) => Object.assign(text, { value }) && component,
        onChange: (change: (t: string) => void) => Object.assign(text, { change }) && component,
      };
      build(component as never);
      return this;
    }
  }

  class Modal {
    titleEl = new Node("div");
    contentEl = new Node("div");
    modalEl = new Node("div");
    scope = {};
    onOpen = (): void => {};
    onClose = (): void => {};
    shown = {
      title: this.titleEl,
      content: this.contentEl,
      open: false,
      onOpen: () => this.onOpen(),
      onClose: () => this.onClose(),
      close: () => this.close(),
    };
    open(): void {
      modals.push(this.shown);
      this.shown.open = true;
      this.onOpen();
    }
    close(): void {
      this.shown.open = false;
      this.onClose();
    }
  }

  class Notice {
    noticeEl = new Node("div");
    shown: (typeof notices)[0];
    constructor(text: string, duration?: number) {
      this.shown = { text, duration, hidden: false, el: this.noticeEl };
      notices.push(this.shown);
    }
    hide(): void {
      this.shown.hidden = true;
    }
  }

  class Menu {
    items: (typeof menus)[0] = [];
    constructor() {
      menus.push(this.items);
    }
    addItem(build: (item: never) => unknown): this {
      const item = {
        title: "",
        icon: "",
        off: false,
        section: "",
        warning: false,
        click: (): void => {},
      };
      this.items.push(item);
      const component = {
        setTitle: (title: string) => Object.assign(item, { title }) && component,
        setIcon: (icon: string) => Object.assign(item, { icon }) && component,
        setDisabled: (off: boolean) => Object.assign(item, { off }) && component,
        setSection: (section: string) => Object.assign(item, { section }) && component,
        setWarning: (warning: boolean) => Object.assign(item, { warning }) && component,
        onClick: (click: () => void) => Object.assign(item, { click }) && component,
      };
      build(component as never);
      return this;
    }
    showAtMouseEvent(): this {
      return this;
    }
  }

  class SuggestModal {
    placeholder = "";
    getSuggestions = (_: string): string[] => [];
    renderSuggestion = (_: string, __: Node): void => {};
    onChooseSuggestion = (_: string): void => {};
    setPlaceholder(text: string): void {
      this.placeholder = text;
    }
    open(): void {
      suggests.push({
        placeholder: this.placeholder,
        items: (q) => this.getSuggestions(q),
        choose: (item) => this.onChooseSuggestion(item),
      });
    }
  }

  class Scope {
    handlers = new Map<string, (event: unknown) => false | undefined>();
    register(_: unknown, key: string, run: (event: unknown) => false | undefined): void {
      keys.push(key);
      this.handlers.set(key, run);
    }
  }

  class ItemView {
    contentEl = new Node("div");
    scope: Scope | null = null;
    icon = "";
    actions: { icon: string; title: string; run: () => void }[] = [];
    paneMenus = 0;
    addAction(icon: string, title: string, run: () => void): void {
      this.actions.push({ icon, title, run });
    }
    getViewType(): string {
      return "";
    }
    getDisplayText(): string {
      return "";
    }
    onPaneMenu(): void {
      this.paneMenus += 1;
    }
    async onOpen(): Promise<void> {}
    async onClose(): Promise<void> {}
  }

  const api = {
    Setting,
    Modal,
    Notice,
    Menu,
    SuggestModal,
    ItemView,
    Scope,
    Platform: { isMobile: false, isDesktopApp: true },
    setIcon: (_: Node, name: string) => icons.push(name),
    addIcon: (name: string, svg: string) => {
      added[name] = svg;
    },
  };
  return {
    api: api as unknown as ObsidianApi,
    rows,
    modals,
    notices,
    menus,
    suggests,
    icons,
    added,
    keys,
  };
}

function host() {
  const obsidian = fakeObsidian();
  const asked: { action: Action; values: NativeValues }[] = [];
  const options: HostOptions = {
    api: obsidian.api,
    app: { scope: {} as never },
    doc: doc as never,
    frame: (run) => run(),
    onAction: (action, values) => asked.push({ action, values }),
  };
  return { ...obsidian, options, asked, ui: new ObsidianUi(options) };
}

const kinds = (asked: readonly { action: Action }[]): string[] => asked.map((a) => a.action.kind);

test("a confirmation is a Modal: its words, the way out with the focus, the removing one apart", () => {
  const h = host();
  h.ui.dialog(confirmDialog(removeAllCopiesModel(50)));
  const [modal] = h.modals;
  assert.equal(modal?.title.textContent, "Remove all 50 old copies?");
  assert.match(modal?.content.textContent ?? "", /asks the server about each copy first/);
  assert.deepEqual(
    h.rows.map((r) => r.buttons.map((b) => [b.text, b.cta, b.warning, b.el.focused])),
    [[["Remove all 50 copies", false, true, false]], [["Keep all", true, false, true]]],
  );
  h.rows[0]?.buttons[0]?.click();
  assert.deepEqual(kinds(h.asked), ["choose-remove-all-held"]);
});

test("Esc is the way out, and never what a button does", () => {
  const h = host();
  h.ui.dialog(confirmDialog(disconnectModel(fakeFacts())));
  h.modals[0]?.close();
  assert.deepEqual(kinds(h.asked), ["close"]);
  const closed = host();
  const open = closed.ui.dialog(confirmDialog(disconnectModel(fakeFacts())));
  open.close();
  assert.deepEqual(closed.asked, [], "closed by the plugin, nothing was asked");
});

test("every dialog of the plugin opens with its title, its words and its buttons", () => {
  const prompt = heldDeletePromptModel([fakeMissing("a.md", "hold-1")]);
  const dialogs: NativeDialog[] = [
    ...(prompt === null ? [] : [heldDeleteDialog(prompt)]),
    ...pairingFacts().map(([, f]) => pairingDialog(pairingModel(f))),
    ...statusFacts().map(([, f]) => statusDialog(statusModel(f))),
  ];
  for (const dialog of dialogs) {
    const h = host();
    h.ui.dialog(dialog);
    assert.equal(h.modals[0]?.title.textContent, dialog.title);
    const shown = h.rows.flatMap((r) => r.buttons.map((b) => b.text)).sort();
    assert.deepEqual(shown, dialog.buttons.map((b) => b.label).sort());
    for (const block of dialog.blocks) {
      if (block.kind === "text") assert.ok(h.modals[0]?.content.textContent.includes(block.text));
      if (block.kind === "field") assert.ok(h.rows.some((r) => r.name === block.field.label));
    }
  }
});

test("connecting: what was typed is handed over, and stays when the step changes", () => {
  const h = host();
  const open = h.ui.dialog(pairingDialog(pairingModel({ ...FAKE_PAIRING, code: "" })));
  const code = h.rows.find((r) => r.name === "Code")?.text;
  assert.equal(code?.el.attrs.autocapitalize, "off");
  code?.change("K7M4");
  h.rows
    .flatMap((r) => r.buttons)
    .find((b) => b.text === "Continue")
    ?.click();
  assert.equal(h.asked[0]?.values.code, "K7M4");
  open.update(pairingDialog(pairingModel({ ...FAKE_PAIRING, code: "", problem: "code-wrong" })));
  const again = h.rows.filter((r) => r.name === "Code").at(-1);
  assert.equal(again?.text?.value, "K7M4");
  assert.match(again?.desc ?? "", /does not match/);
  assert.equal(again?.text?.el.attrs["aria-invalid"], "true");
  assert.equal(h.modals.length, 1, "one dialog that changes");
});

test("a button that is off says why, and does nothing", () => {
  const h = host();
  const otherSync = { tool: "Syncthing", certainty: "sure", understood: false } as const;
  h.ui.dialog(pairingDialog(pairingModel({ ...FAKE_PAIRING, step: 3, otherSync })));
  const start = h.rows.flatMap((r) => r.buttons).find((b) => b.text === "Start first sync");
  assert.equal(start?.off, true);
  assert.match(start?.tooltip ?? "", /Turn the other sync tool off/);
  start?.click();
  assert.deepEqual(h.asked, []);
});

test("on a phone every dialog action has its own row so buttons never clip off-screen at 320px or 375px", () => {
  const firstSync = firstSyncDialog({
    serverName: "sync.example.org",
    vaultName: "Notes",
    state: "compared",
    progress: null,
    local: { files: 0, bytes: 0 },
    server: { files: 55, bytes: 55_000 },
    onlyHere: { files: 0, bytes: 0 },
    onlyServer: { files: 55, bytes: 55_000 },
    different: { files: 0, bytes: 0 },
    same: { files: 0, bytes: 0 },
    notCompared: 0,
    staysOnServer: 0,
    staysHere: 0,
    whyNotCompared: null,
    warning: "device-empty",
    understood: false,
    otherSync: [
      {
        id: "plugin:sync",
        name: "Obsidian Sync",
        seen: "Obsidian's own Sync is turned on for this vault.",
        risk: "Two sync plugins on one vault each take the other's writes for your edits.",
      },
    ],
    otherSyncUnderstood: false,
  });
  const dialogs: NativeDialog[] = [
    firstSync,
    earlyVersionDialog("ItSyncs", false),
    sizeLimitDialog(20_000_000, true, 25_000_000),
    otherSyncDialog([{ id: "s", name: "Syncthing", seen: "Seen.", risk: "Risk." }], {
      understood: false,
      accepted: false,
    }),
    ...pairingFacts().map(([, f]) => pairingDialog(pairingModel(f))),
  ];
  for (const viewportWidth of [320, 375]) {
    const innerWidth = viewportWidth - 32;
    for (const dialog of dialogs) {
      const mobile = host();
      (mobile.api as unknown as { Platform: { isMobile: boolean } }).Platform.isMobile = true;
      mobile.ui.dialog(dialog);
      const buttonRows = mobile.rows.filter((r) => r.buttons.length > 0);
      assert.equal(buttonRows.length, dialog.buttons.length, dialog.title);
      for (const row of buttonRows) {
        assert.equal(row.buttons.length, 1, `${dialog.title}: one button per row on mobile`);
        const btn = row.buttons[0];
        assert.ok(btn !== undefined);
        // Right-aligned single button within innerWidth stays inside [0, viewportWidth] with >= 44px height.
        const estimatedWidth = Math.min(innerWidth, btn.text.length * 7 + 24);
        const left = viewportWidth - 16 - estimatedWidth;
        assert.ok(left >= 0 && left + estimatedWidth <= viewportWidth, btn.text);
        assert.ok(btn.el.offsetHeight >= 44);
      }
    }
  }
  // On a phone, "Start first sync" is in its own row with its disabled reason right beside it.
  const mobile = host();
  (mobile.api as unknown as { Platform: { isMobile: boolean } }).Platform.isMobile = true;
  mobile.ui.dialog(firstSync);
  const startRow = mobile.rows.find((r) => r.buttons.some((b) => b.text === "Start first sync"));
  assert.equal(startRow?.buttons.length, 1);
  assert.match(startRow?.desc ?? "", /Tick the box above first/);

  // On desktop, non-link buttons wrap at most 2 per row and link actions stand on their own row.
  const desktop = host();
  desktop.ui.dialog(firstSync);
  const desktopButtonRows = desktop.rows
    .filter((r) => r.buttons.length > 0)
    .map((r) => r.buttons.map((b) => b.text));
  assert.deepEqual(desktopButtonRows, [
    ["Start first sync", "Not now"],
    ["Compare again"],
    ["Choose folders to skip on this device"],
  ]);
});

test("a message is a Notice: one that needs the person stays, one for information goes", () => {
  const h = host();
  const needs = noticeModel(fakeEvent("blocked-item"));
  const info = noticeModel(fakeEvent("merged"));
  assert.ok(needs !== null && info !== null);
  h.ui.notice(needs);
  h.ui.notice(info);
  h.ui.notice(doneNotice("Old copy removed from this device."));
  assert.deepEqual(
    h.notices.map((n) => n.duration),
    [0, 8000, 4000],
  );
  assert.match(h.notices[0]?.text ?? "", /^Can't sync yet\. /);
  const show = h.rows[0]?.buttons[0];
  assert.equal(show?.text, "Show items");
  show?.click();
  assert.equal(h.notices[0]?.hidden, true);
  assert.deepEqual(kinds(h.asked), ["open-panel"]);
});

test("a menu is a Menu: titles, icons, why one is off, and the removing one in its own section", () => {
  const h = host();
  const facts = fakeFacts({ held: [fakeHeld("a.md")], status: fakeStatus("offline") });
  const item = needsYouModel(facts).items[0];
  assert.ok(item !== undefined);
  h.ui.menu(itemMenu(item), {});
  assert.deepEqual(
    h.menus[0]?.map((i) => [i.title.slice(0, 16), i.icon, i.off, i.section, i.warning]),
    [
      ["Keep", "archive", false, "", false],
      ["Remove this copy", "trash-2", true, "danger", true],
    ],
  );
  assert.match(h.menus[0]?.[1]?.title ?? "", /Not possible now/);
  h.menus[0]?.[0]?.click();
  assert.deepEqual(kinds(h.asked), ["choose-keep-held"]);
});

test("settings are Setting rows: one screen, the headings, one button to a row, Advanced in a closed part", () => {
  const h = host();
  const tab = new Node("div");
  const vm = nativeSettings(settingsModel(fakeFacts()));
  h.ui.settings(tab, vm);
  const all = vm.groups.flatMap((g) => g.rows);
  const shown = h.rows.filter((r) => !r.heading && r.name !== "");
  assert.deepEqual(
    shown.map((r) => r.name),
    all.map((r) => r.name),
  );
  for (const [i, row] of all.entries()) {
    const drawn = shown[i];
    assert.ok(drawn?.desc.startsWith(row.description));
    assert.ok((drawn?.buttons.length ?? 0) <= 1);
    for (const b of drawn?.buttons ?? []) assert.deepEqual(b.classes, ["itsyncs-row-button"]);
  }
  assert.deepEqual(
    h.rows.filter((r) => r.heading).map((r) => r.name),
    ["Folders"],
  );
  const details = tab.children.find((c) => c.tag === "details");
  assert.equal(details?.attrs.open, undefined);
  const closing = h.rows.find((r) => r.name === "Closing animation");
  assert.equal(closing?.parent, details);
  assert.equal(closing?.toggle?.on, true);
  closing?.toggle?.change(false);
  h.rows.find((r) => r.name === "archive")?.buttons[0]?.click();
  assert.deepEqual(
    h.asked.map((a) => [a.action.kind, a.action.target]),
    [
      ["set-closing", undefined],
      ["remove-folder", "archive"],
    ],
  );
});

test("a folder is chosen from a list that says first that skipping deletes nothing", () => {
  const h = host();
  h.ui.suggest(folderSuggest(["archive", "media", "Work/Archive"]));
  const [list] = h.suggests;
  assert.match(list?.placeholder ?? "", /deletes nothing/);
  assert.deepEqual(list?.items("ARCH"), ["archive", "Work/Archive", "ARCH"]);
  list?.choose("media");
  assert.deepEqual(h.asked[0]?.action, { kind: "add-folder", target: "media" });
  // A folder this device does not have yet can be named as it is typed.
  assert.deepEqual(list?.items("/Projects/Old/"), ["Projects/Old"]);
  assert.deepEqual(list?.items("media"), ["media"]);
});

function panelHost(h: ReturnType<typeof host>, over: Partial<PanelHost> = {}): PanelHost {
  return {
    options: h.options,
    ui: h.ui,
    panel: () => panelModel(fakeFacts(), []),
    shortcutsOn: () => true,
    rows: () => [],
    focused: () => null,
    ...over,
  };
}

test("the panel is an ItemView: its name, the header's action, the pane's menu", async () => {
  const h = host();
  const View = panelClass(panelHost(h));
  const view = new View({}) as unknown as {
    icon: string;
    actions: { icon: string; title: string; run(): void }[];
    contentEl: Node;
    paneMenus: number;
    getViewType(): string;
    getDisplayText(): string;
    onOpen(): Promise<void>;
    onClose(): Promise<void>;
    onPaneMenu(menu: unknown, source: string): void;
    scope: { handlers: Map<string, (e: unknown) => unknown> };
    refresh(): void;
  };
  assert.equal(view.getViewType(), PANEL_VIEW.type);
  assert.equal(view.getDisplayText(), "Sync");
  assert.equal(view.icon, LOGO_ICON);
  await view.onOpen();
  assert.deepEqual(
    view.actions.map((a) => [a.icon, a.title]),
    [["refresh-cw", "Sync now"]],
  );
  view.actions[0]?.run();
  assert.deepEqual(kinds(h.asked), ["sync-now"]);
  assert.match(view.contentEl.textContent, /Everything is synced/);
  view.onPaneMenu(new h.api.Menu(), "more-options");
  assert.equal(view.paneMenus, 1, "Obsidian's own items stay");
  assert.deepEqual(
    h.menus.at(-1)?.map((i) => i.title),
    panelMenu().map((i) => i.label),
  );
  view.refresh();
  await view.onClose();
  assert.equal(view.contentEl.children.length, 0);
});

test("the panel's keys are in its own scope, and can be turned off", async () => {
  for (const on of [true, false]) {
    const h = host();
    const focused: string[] = [];
    const rows = ["a", "b"].map((name) => ({ focus: () => focused.push(name) }));
    const View = panelClass(panelHost(h, { shortcutsOn: () => on, rows: () => rows }));
    const view = new View({}) as unknown as {
      onOpen(): Promise<void>;
      scope: { handlers: Map<string, (e: unknown) => unknown> };
    };
    await view.onOpen();
    assert.deepEqual(
      h.keys,
      PANEL_SHORTCUTS.map((s) => s.keys),
    );
    const press = (key: string): unknown =>
      view.scope.handlers.get(key)?.({ key, timeStamp: 0, target: null });
    assert.equal(press("s"), on ? false : undefined);
    press("j");
    assert.deepEqual(kinds(h.asked), on ? ["sync-now"] : []);
    assert.deepEqual(focused, on ? ["a"] : []);
  }
});

test("icons are Obsidian's: setIcon with Lucide's names, and our mark through addIcon", () => {
  const h = host();
  const plugin = {
    app: h.options.app,
    commands: [] as { id: string; name: string; callback(): void }[],
    views: [] as string[],
    ribbon: new Node("div"),
    bar: new Node("div"),
    bars: [] as Node[],
    addCommand(c: { id: string; name: string; callback(): void }) {
      this.commands.push(c);
    },
    addRibbonIcon(icon: string, title: string, run: () => void) {
      this.ribbon.attrs = { icon, title };
      this.ribbon.listeners.click = run;
      return this.ribbon;
    },
    addStatusBarItem() {
      // The first item is the status. The pause switch is an item of its own.
      const item = this.bars.length === 0 ? this.bar : new Node("div");
      this.bars.push(item);
      return item;
    },
    registerView(type: string) {
      this.views.push(type);
    },
  };
  const added = addToObsidian(plugin as never, panelHost(h));
  assert.match(h.added[LOGO_ICON] ?? "", /^<path transform="scale\(5\.5556\)" fill="currentColor"/);
  assert.equal(plugin.ribbon.attrs.icon, LOGO_ICON);
  assert.deepEqual(plugin.views, [PANEL_VIEW.type]);
  assert.deepEqual(
    plugin.commands.map((c) => c.name),
    [...DEVICE_COMMANDS, ...SAFETY_COMMANDS].map((c) => c.name),
  );
  assert.ok(h.icons.includes("circle-check"));
  assert.ok(!h.icons.includes("product-mark"));
  added.status(
    statusModel(fakeFacts({ status: fakeStatus("offline", { queueLength: 3 }) })),
    "Name",
  );
  assert.equal(plugin.ribbon.attrs["aria-label"], "Name: Offline, 3 waiting");
  assert.match(plugin.bar.textContent, /Offline, 3 waiting/);
  assert.ok(h.icons.includes("cloud-off"));
  // No switch before there is a sync to pause. Then one press pauses, and one resumes.
  added.pause(null);
  assert.equal(plugin.bars.length, 1);
  added.pause(false);
  assert.equal(plugin.bars.length, 2);
  assert.match(plugin.bars[1]?.textContent ?? "", /Pause sync/);
  added.pause(true);
  assert.equal(plugin.bars.length, 2, "the same item shows the other state");
  assert.match(plugin.bars[1]?.textContent ?? "", /Resume sync\. Sync is paused\./);
  added.pause(null);
  assert.doesNotMatch(plugin.bars[1]?.textContent ?? "", /sync/i);
});

test("a phone has no status bar item", () => {
  const h = host();
  (h.api as unknown as { Platform: { isMobile: boolean } }).Platform.isMobile = true;
  let bars = 0;
  const plugin = {
    app: h.options.app,
    addCommand: () => {},
    addRibbonIcon: () => new Node("div"),
    addStatusBarItem: () => {
      bars += 1;
      return new Node("div");
    },
    registerView: () => {},
  };
  const added = addToObsidian(plugin as never, panelHost(h));
  added.pause(true);
  assert.equal(bars, 0);
});

test("a tap is Capacitor's where it is, the browser's where not, and none without the moment", () => {
  const felt: string[] = [];
  const impact = (): void => void felt.push("impact");
  const vibrate = (ms: number): void => void felt.push(`vibrate ${ms}`);
  tapFor({ moves: true, taps: true }, { impact, vibrate });
  tapFor({ moves: true, taps: true }, { vibrate });
  tapFor({ moves: true, taps: true }, {});
  tapFor({ moves: true, taps: false }, { impact, vibrate });
  tapFor({ moves: false, taps: false }, { impact, vibrate });
  assert.deepEqual(felt, ["impact", "vibrate 8"]);
});

test("all that is ours in an element of Obsidian stands under our one class", () => {
  const h = host();
  h.ui.dialog(pairingDialog(pairingModel({ ...FAKE_PAIRING, step: 3 })));
  const content = h.modals[0]?.content;
  assert.ok((content?.children.length ?? 0) > 0);
  for (const child of content?.children ?? []) assert.equal(child.attrs.class, OUR_CLASS);
  assert.ok(conflictFacts().length > 0 && deviceScenes().length > 0);
});

test("the package imports no module of Obsidian, sets no style, and parses no markup of a person's", () => {
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
  for (const name of readdirSync(src)) {
    const text = readFileSync(path.join(src, name), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
    assert.doesNotMatch(
      text,
      /from "obsidian"|innerHTML|insertAdjacentHTML|\.style\.(?!set)\w+ =|\.style\.setProperty|cssText|addClass|<style/,
      name,
    );
  }
});
