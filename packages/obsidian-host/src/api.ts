/**
 * The parts of Obsidian's published plugin API this package calls, and no more. The plugin passes the
 * real module in, so nothing is imported here and the tests can watch every call.
 *
 * Names and shapes: Obsidian's developer documentation, for version 1.7.
 */

export interface DomNode {
  textContent: string | null;
  appendChild(node: never): unknown;
  replaceChildren(): void;
  setAttribute(name: string, value: string): void;
}

export interface HostDocument {
  createElement(tag: string): DomNode;
  createElementNS(namespace: string, tag: string): DomNode;
  createTextNode(text: string): unknown;
  createDocumentFragment(): DomNode;
}

export interface ButtonComponent {
  readonly buttonEl: DomNode & { focus(): void };
  setButtonText(text: string): this;
  setCta(): this;
  setWarning(): this;
  setDisabled(off: boolean): this;
  setTooltip(text: string): this;
  setClass(name: string): this;
  onClick(run: () => void): this;
}

export interface ToggleComponent {
  setValue(on: boolean): this;
  onChange(run: (on: boolean) => void): this;
}

export interface TextComponent {
  readonly inputEl: DomNode;
  setValue(text: string): this;
  onChange(run: (text: string) => void): this;
}

export interface Setting {
  setName(name: string): this;
  setDesc(desc: string | DomNode): this;
  setHeading(): this;
  addButton(build: (button: ButtonComponent) => unknown): this;
  addToggle(build: (toggle: ToggleComponent) => unknown): this;
  addText(build: (text: TextComponent) => unknown): this;
}

export interface KeyEvent {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly timeStamp: number;
  readonly target: unknown;
}

export interface Scope {
  register(
    modifiers: readonly string[] | null,
    key: string | null,
    run: (event: KeyEvent) => false | undefined,
  ): unknown;
}

export interface Modal {
  readonly contentEl: DomNode;
  readonly modalEl: DomNode;
  readonly titleEl: DomNode;
  readonly scope: Scope;
  onOpen: () => void;
  onClose: () => void;
  open(): void;
  close(): void;
}

export interface Notice {
  readonly noticeEl: DomNode;
  hide(): void;
}

export interface MenuItem {
  setTitle(title: string): this;
  setIcon(icon: string): this;
  setDisabled(off: boolean): this;
  setWarning?(on: boolean): this;
  setSection?(section: string): this;
  onClick(run: () => void): this;
}

export interface Menu {
  addItem(build: (item: MenuItem) => unknown): this;
  showAtMouseEvent(event: never): this;
}

export interface SuggestModal {
  setPlaceholder(text: string): void;
  getSuggestions: (query: string) => string[];
  renderSuggestion: (item: string, element: DomNode) => void;
  onChooseSuggestion: (item: string) => void;
  open(): void;
}

/** A view of a workspace leaf. */
export interface ItemView {
  readonly contentEl: DomNode;
  scope: Scope | null;
  icon: string;
  addAction(icon: string, title: string, run: () => void): unknown;
  getViewType(): string;
  getDisplayText(): string;
  onPaneMenu(menu: Menu, source: string): void;
  onOpen(): Promise<void>;
  onClose(): Promise<void>;
}

export interface App {
  readonly scope: Scope;
}

export interface Command {
  readonly id: string;
  readonly name: string;
  readonly callback: () => void;
}

export interface Plugin {
  readonly app: App;
  addCommand(command: Command): unknown;
  addRibbonIcon(icon: string, title: string, run: () => void): DomNode;
  addStatusBarItem(): DomNode;
  registerView(type: string, create: (leaf: unknown) => unknown): void;
}

/** `import * as obsidian from "obsidian"` has all of these. */
export interface ObsidianApi {
  readonly Setting: new (container: DomNode) => Setting;
  readonly Modal: new (app: App) => Modal;
  readonly Notice: new (message: string | DomNode, duration?: number) => Notice;
  readonly Menu: new () => Menu;
  readonly SuggestModal: new (app: App) => SuggestModal;
  readonly ItemView: new (leaf: unknown) => ItemView;
  readonly Scope: new (parent?: Scope) => Scope;
  readonly Platform: { readonly isMobile: boolean; readonly isDesktopApp: boolean };
  setIcon(element: DomNode, name: string): void;
  addIcon(name: string, svg: string): void;
}

/** What a phone offers for a short tap. Each is missing where the platform has none. */
export interface Haptics {
  /** Capacitor's haptics, where the app exposes them. */
  impact?(options: { readonly style: "LIGHT" }): unknown;
  /** `navigator.vibrate`. */
  vibrate?(milliseconds: number): unknown;
}
