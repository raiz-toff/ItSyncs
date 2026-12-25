/**
 * The plugin's dialogs, messages, menus, choices and setting rows, with Obsidian's own controls. What
 * Obsidian has no control for is one of our views, in an element of our own class.
 */
import {
  type ButtonVm,
  blockView,
  detailsView,
  h,
  isOwnBlock,
  type LiveView,
  live,
  MORE,
  type NativeBlock,
  type NativeDialog,
  type NativeIcon,
  type NativeListener,
  type NativeMenuItem,
  type NativeOpen,
  type NativeSettingRow,
  type NativeSettings,
  type NativeSuggest,
  type NativeUi,
  type NoticeVm,
  type VElement,
} from "@obsidockd/ui";
import type {
  App,
  ButtonComponent,
  DomNode,
  HostDocument,
  Modal,
  ObsidianApi,
  Setting,
} from "./api.js";

export interface HostOptions {
  readonly api: ObsidianApi;
  readonly app: App;
  readonly doc: HostDocument;
  readonly frame: (run: () => void) => void;
  readonly onResize?: (element: unknown, listener: () => void) => () => void;
  readonly onAction: NativeListener;
}

/** The class every element of ours stands under. */
export const OUR_CLASS = "itsyncs-root";
/** Our width for a row's button, so that a column of them ends at one line. */
export const ROW_BUTTON_CLASS = "itsyncs-row-button";

/** Draws one of our views into an element of our own class, with Obsidian's icons. */
export function ownView(options: HostOptions, parent: DomNode, tree: VElement): LiveView {
  const box = options.doc.createElement("div");
  box.setAttribute("class", OUR_CLASS);
  const view = live(options.doc as never, tree, {
    onAction: (action) => options.onAction(action, {}),
    frame: options.frame,
    icon: (element, name) => {
      if (name !== "product-mark") options.api.setIcon(element as DomNode, name);
    },
    ...(options.onResize === undefined ? {} : { onResize: options.onResize }),
  });
  box.appendChild(view.node as never);
  parent.appendChild(box as never);
  return view;
}

function buttonOf(component: ButtonComponent, vm: ButtonVm, run: () => void): void {
  component.setButtonText(vm.label).onClick(run);
  if (vm.style === "main") component.setCta();
  if (vm.style === "danger") component.setWarning();
  if (vm.off !== null) component.setDisabled(true).setTooltip(vm.off);
}

/** Groups dialog buttons into Setting rows that never clip off-screen on phones or narrow modals. */
export function dialogButtonRows(
  buttons: readonly ButtonVm[],
  isMobile: boolean,
): readonly (readonly ButtonVm[])[] {
  // What removes something has a row of its own, away from the way out.
  const rows: ButtonVm[][] = buttons.filter((b) => b.style === "danger").map((vm) => [vm]);
  const rest = buttons.filter((b) => b.style !== "danger");
  if (rest.length === 0) return rows;
  // On a phone, Obsidian's `.setting-item-control` does not wrap, so each action has its own row.
  if (isMobile) {
    for (const vm of rest) rows.push([vm]);
    return rows;
  }
  const main = rest.filter((b) => b.style !== "link");
  const links = rest.filter((b) => b.style === "link");
  for (let i = 0; i < main.length; i += 2) rows.push(main.slice(i, i + 2));
  for (const link of links) rows.push([link]);
  return rows;
}

class OpenDialog implements NativeOpen {
  readonly #options: HostOptions;
  readonly #modal: Modal;
  #dialog: NativeDialog;
  #values: Record<string, string> = {};
  #views: LiveView[] = [];
  #acted = false;

  constructor(options: HostOptions, dialog: NativeDialog) {
    this.#options = options;
    this.#dialog = dialog;
    this.#modal = new options.api.Modal(options.app);
    this.#modal.onOpen = () => this.#draw();
    this.#modal.onClose = () => {
      this.#clear();
      // Esc and the close button mean the way out, and never what a button does.
      if (!this.#acted) options.onAction(this.#dialog.dismiss, {});
    };
    this.#modal.open();
  }

  update(dialog: NativeDialog): void {
    this.#dialog = dialog;
    this.#clear();
    this.#draw();
  }

  close(): void {
    this.#acted = true;
    this.#modal.close();
  }

  #clear(): void {
    for (const view of this.#views) view.stop();
    this.#views = [];
    this.#modal.contentEl.replaceChildren();
  }

  #act(vm: ButtonVm): void {
    if (vm.off !== null) return;
    this.#options.onAction(vm.action, { ...this.#values });
  }

  #draw(): void {
    const { contentEl, titleEl } = this.#modal;
    const { api } = this.#options;
    titleEl.textContent = this.#dialog.title;
    for (const block of this.#dialog.blocks) this.#block(block);
    const { buttons, focus } = this.#dialog;
    for (const group of dialogButtonRows(buttons, api.Platform.isMobile)) {
      const row = new api.Setting(contentEl);
      // A phone has no tooltip, so why a button is off stands beside it as text.
      const why = [
        ...new Set(
          group.flatMap((vm) => (vm.style === "danger" || vm.off === null ? [] : [vm.off])),
        ),
      ];
      if (why.length > 0) row.setDesc(why.join(" "));
      for (const vm of group) {
        row.addButton((b) => {
          buttonOf(b, vm, () => this.#act(vm));
          if (vm !== buttons[focus]) return;
          b.buttonEl.focus();
          // Obsidian puts the focus on the dialog itself once it has opened.
          this.#options.frame(() => b.buttonEl.focus());
        });
      }
    }
  }

  #block(block: NativeBlock): void {
    const { contentEl } = this.#modal;
    if (isOwnBlock(block)) {
      this.#views.push(
        ownView(this.#options, contentEl, h("div", { class: "itsyncs-body" }, blockView(block))),
      );
      return;
    }
    const setting = new this.#options.api.Setting(contentEl);
    if (block.kind === "toggle") {
      setting
        .setName(block.label)
        .addToggle((t) =>
          t.setValue(block.on).onChange(() => this.#options.onAction(block.action, {})),
        );
      return;
    }
    const { field } = block;
    const value = this.#values[field.name] ?? field.value;
    this.#values[field.name] = value;
    setting.setName(field.label);
    const said = field.problem ?? field.help;
    if (said !== null) setting.setDesc(said);
    setting.addText((t) => {
      t.setValue(value).onChange((typed) => {
        this.#values[field.name] = typed;
      });
      t.inputEl.setAttribute("aria-label", field.label);
      if (field.problem !== null) t.inputEl.setAttribute("aria-invalid", "true");
      if (field.kind !== "text") {
        t.inputEl.setAttribute("autocapitalize", "off");
        t.inputEl.setAttribute("spellcheck", "false");
      }
    });
  }
}

export class ObsidianUi implements NativeUi {
  readonly #options: HostOptions;

  constructor(options: HostOptions) {
    this.#options = options;
  }

  dialog(dialog: NativeDialog): NativeOpen {
    return new OpenDialog(this.#options, dialog);
  }

  notice(vm: NoticeVm): { close(): void } {
    const { api, doc, onAction } = this.#options;
    const words = vm.title === null ? vm.text : `${vm.title}. ${vm.text}`;
    // 0 keeps it until the person closes it.
    const notice = new api.Notice(words, vm.secondsShown === null ? 0 : vm.secondsShown * 1000);
    const act = vm.button;
    if (act !== null) {
      const box = doc.createElement("div");
      notice.noticeEl.appendChild(box as never);
      new api.Setting(box).addButton((b) =>
        buttonOf(b, { ...act, style: "plain" }, () => {
          notice.hide();
          onAction(act.action, {});
        }),
      );
    }
    return { close: () => notice.hide() };
  }

  menu(items: readonly NativeMenuItem[], event: unknown): void {
    const menu = new this.#options.api.Menu();
    this.fill(menu, items);
    menu.showAtMouseEvent(event as never);
  }

  /** Adds our items to a menu of Obsidian, such as the one of a view. */
  fill(menu: InstanceType<ObsidianApi["Menu"]>, items: readonly NativeMenuItem[]): void {
    for (const vm of items) {
      menu.addItem((item) => {
        item
          .setTitle(vm.off === null ? vm.label : `${vm.label} (${vm.off})`)
          .setIcon(vm.icon)
          .setDisabled(vm.off !== null)
          .onClick(() => this.#options.onAction(vm.action, {}));
        // Obsidian draws each section apart, so what removes is never next to the safe ones.
        if (vm.danger) {
          item.setSection?.("danger");
          item.setWarning?.(true);
        }
      });
    }
  }

  suggest(vm: NativeSuggest): void {
    const { api, app, onAction } = this.#options;
    const modal = new api.SuggestModal(app);
    modal.setPlaceholder(vm.placeholder);
    modal.getSuggestions = (query) => {
      const wanted = query.toLowerCase();
      const found = vm.items.filter((item) => item.toLowerCase().includes(wanted));
      const typed = query.trim().replace(/^\/+|\/+$/g, "");
      const same = vm.items.some((item) => item.toLowerCase() === typed.toLowerCase());
      return vm.typed === true && typed !== "" && !same ? [...found, typed] : found;
    };
    modal.renderSuggestion = (item, element) => {
      element.textContent = item;
    };
    modal.onChooseSuggestion = (item) => onAction({ kind: vm.action, target: item }, {});
    modal.open();
  }

  settings(container: unknown, vm: NativeSettings): void {
    const { api, doc } = this.#options;
    const parent = container as DomNode;
    parent.replaceChildren();
    for (const group of vm.groups) {
      let into = parent;
      if (group.heading !== null) {
        if (group.closed) {
          into = doc.createElement("details");
          const summary = doc.createElement("summary");
          summary.textContent = group.heading;
          into.appendChild(summary as never);
          parent.appendChild(into as never);
        } else new api.Setting(parent).setName(group.heading).setHeading();
      }
      for (const row of group.rows) this.#row(into, row);
    }
    new api.Setting(parent).setDesc(vm.footer);
  }

  #row(parent: DomNode, row: NativeSettingRow): void {
    const { api, onAction } = this.#options;
    const setting: Setting = new api.Setting(parent).setName(row.name);
    if (row.description !== "") setting.setDesc(this.#description(row));
    const { toggle } = row;
    if (toggle !== null) {
      setting.addToggle((t) => t.setValue(toggle.on).onChange(() => onAction(toggle.action, {})));
    }
    for (const vm of row.buttons) {
      setting.addButton((b) => {
        buttonOf(b, { ...vm, label: vm.short ?? vm.label }, () => onAction(vm.action, {}));
        b.setClass(ROW_BUTTON_CLASS).setTooltip(vm.off ?? vm.label);
      });
    }
  }

  #description(row: NativeSettingRow): string | DomNode {
    if (row.more === null && row.codes === null) return row.description;
    const { doc } = this.#options;
    const fragment = doc.createDocumentFragment();
    fragment.appendChild(doc.createTextNode(row.description) as never);
    const details = doc.createElement("details");
    const summary = doc.createElement("summary");
    summary.textContent = row.more === null ? MORE.support : MORE.status;
    details.appendChild(summary as never);
    if (row.more !== null) details.appendChild(doc.createTextNode(row.more) as never);
    if (row.codes !== null) {
      ownView(this.#options, details, h("div", { class: "itsyncs-body" }, detailsView(row.codes)));
    }
    fragment.appendChild(details as never);
    return fragment;
  }

  icon(element: unknown, name: NativeIcon): void {
    this.#options.api.setIcon(element as DomNode, name);
  }
}
