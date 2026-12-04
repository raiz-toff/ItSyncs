/**
 * A look-alike of Obsidian's own controls, for the preview page and the tests. It draws the same data
 * the host gives to the real ones, with Obsidian's class names and the stand-in stylesheet. The plugin
 * never loads this file.
 */
import { blockView, isOwnBlock } from "../blocks.js";
import { icon } from "../icons.js";
import { logoMark } from "../logo.js";
import type {
  NativeBlock,
  NativeDialog,
  NativeIcon,
  NativeMenuItem,
  NativeSettingRow,
  NativeSettings,
} from "../native.js";
import { type ButtonVm, detailsView, moreView, type NoticeVm } from "../parts.js";
import { type Action, type Child, h, type VElement, withAction } from "../tree.js";

const CLASS: Readonly<Record<ButtonVm["style"], string>> = {
  main: "mod-cta",
  plain: "",
  danger: "mod-warning",
  link: "mod-link",
};

function lookButton(vm: ButtonVm, focus = false): VElement {
  return withAction(
    h(
      "button",
      {
        type: "button",
        class: CLASS[vm.style] === "" ? null : CLASS[vm.style],
        autofocus: focus,
        "aria-disabled": vm.off === null ? null : "true",
        title: vm.off,
      },
      vm.label,
      vm.off === null ? null : h("span", { class: "itsyncs-sr" }, ` ${vm.off}`),
    ),
    vm.action,
  );
}

const own = (...children: readonly Child[]): VElement =>
  h("div", { class: "itsyncs-root" }, ...children);

const lookIcon = (name: NativeIcon): VElement =>
  name === "itsyncs-logo" ? logoMark({ small: true }) : icon(name);

function lookToggle(id: string, name: string, on: boolean, action: Action): VElement {
  return withAction(
    h("input", {
      id,
      type: "checkbox",
      class: "checkbox-container",
      checked: on,
      "aria-label": name,
    }),
    action,
  );
}

function lookItem(name: Child, description: Child, control: Child, className = ""): VElement {
  return h(
    "div",
    { class: `setting-item ${className}`.trim() },
    h(
      "div",
      { class: "setting-item-info" },
      h("div", { class: "setting-item-name" }, name),
      description === null ? null : h("div", { class: "setting-item-description" }, description),
    ),
    h("div", { class: "setting-item-control" }, control),
  );
}

function lookBlock(block: NativeBlock, id: string): VElement {
  if (isOwnBlock(block)) return own(blockView(block));
  if (block.kind === "toggle") {
    return lookItem(block.label, null, lookToggle(id, block.label, block.on, block.action));
  }
  const { field } = block;
  const problem = `${field.id}-problem`;
  const required = field.required ? " (required)" : "";
  return lookItem(
    h("label", { for: field.id }, `${field.label}${required}`),
    field.problem === null ? field.help : h("span", { id: problem, role: "alert" }, field.problem),
    h("input", {
      id: field.id,
      name: field.name,
      type: "text",
      value: field.value,
      autocomplete: "off",
      "aria-invalid": field.problem === null ? null : "true",
      "aria-describedby": field.problem === null ? null : problem,
    }),
  );
}

export function lookDialog(dialog: NativeDialog): VElement {
  const title = `${dialog.id}-title`;
  return h(
    "dialog",
    { class: dialog.wide ? "modal is-wide" : "modal", "aria-labelledby": title },
    h("h2", { id: title, class: "modal-title" }, dialog.title),
    h(
      "div",
      { class: "modal-content" },
      dialog.blocks.map((block, i) => lookBlock(block, `${dialog.id}-${i}`)),
    ),
    dialog.buttons
      .filter((b) => b.style === "danger")
      .map((b) => h("div", { class: "setting-item" }, lookButton(b))),
    h(
      "div",
      { class: "modal-button-container" },
      dialog.buttons.length === 0
        ? lookButton({ label: "Close", action: dialog.dismiss, style: "plain", off: null })
        : dialog.buttons
            .filter((b) => b.style !== "danger")
            .map((b) => lookButton(b, b === dialog.buttons[dialog.focus])),
    ),
  );
}

export function lookNotice(vm: NoticeVm): VElement {
  return h(
    "div",
    { class: "notice", role: vm.tone === "stopped" ? "alert" : "status" },
    h("p", {}, vm.title === null ? null : `${vm.title}. `, vm.text),
    vm.button === null ? null : lookButton({ ...vm.button, style: "plain" }),
    vm.secondsShown === null
      ? lookButton({
          label: "Close",
          action: { kind: "close-notice" },
          style: "link",
          off: null,
        })
      : null,
  );
}

export function lookMenu(items: readonly NativeMenuItem[]): VElement {
  return h(
    "div",
    { class: "menu", role: "group", "aria-label": "Menu" },
    items.map((item) =>
      withAction(
        h(
          "button",
          {
            type: "button",
            class: item.danger ? "menu-item is-warning" : "menu-item",
            "aria-disabled": item.off === null ? null : "true",
            title: item.off,
          },
          lookIcon(item.icon),
          item.label,
        ),
        item.action,
      ),
    ),
  );
}

function lookRow(row: NativeSettingRow, prefix: string): VElement {
  const id = `${prefix}-${row.id}`.replace(/[^\w-]+/g, "-");
  return lookItem(
    row.toggle === null ? row.name : h("label", { for: id }, row.name),
    [
      row.description,
      row.more === null ? null : own(moreView("More", h("p", { class: "itsyncs-text" }, row.more))),
      row.codes === null ? null : own(detailsView(row.codes)),
    ],
    [
      row.toggle === null ? null : lookToggle(id, row.name, row.toggle.on, row.toggle.action),
      row.buttons.map((b) => lookButton({ ...b, label: b.short ?? b.label })),
    ],
  );
}

export function lookSettings(settings: NativeSettings): VElement {
  return h(
    "div",
    { class: "vertical-tab-content" },
    settings.groups.map((group, g) => {
      const rows = group.rows.map((row) => lookRow(row, `set-${g}`));
      if (group.heading === null) return rows;
      const heading = h("div", { class: "setting-item-name" }, group.heading);
      return group.closed
        ? h(
            "details",
            {},
            h("summary", { class: "setting-item setting-item-heading" }, heading),
            rows,
          )
        : [h("div", { class: "setting-item setting-item-heading" }, heading), rows];
    }),
    h("div", { class: "setting-item-description" }, settings.footer),
  );
}

/** The header of a view: its title, and its actions as icons. */
export function lookViewHeader(
  title: string,
  actions: readonly {
    readonly label: string;
    readonly icon: NativeIcon;
    readonly action: Action;
  }[],
): VElement {
  return h(
    "div",
    { class: "view-header" },
    h("span", { class: "view-header-title" }, title),
    actions.map((a) =>
      withAction(
        h(
          "button",
          { type: "button", class: "clickable-icon view-action", "aria-label": a.label },
          lookIcon(a.icon),
        ),
        a.action,
      ),
    ),
  );
}
