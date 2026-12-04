/**
 * A small menu of actions: one button, and a popover the browser opens, closes with Esc and gives the
 * focus back from. Where a browser has no popover (before Chrome 114, Safari 17 and Firefox 125), the
 * actions stand in the page.
 */
import { actionsView, type ButtonVm, h, icon, type VElement } from "@obsidockd/ui";

export function menuView(id: string, label: string, buttons: readonly ButtonVm[]): VElement {
  return h(
    "div",
    { class: "itsyncs-menu-box" },
    h(
      "button",
      {
        type: "button",
        class: "itsyncs-icon-btn",
        popovertarget: id,
        title: label,
      },
      icon("ellipsis"),
      h("span", { class: "itsyncs-sr" }, label),
    ),
    h(
      "div",
      { id, class: "itsyncs-pop", popover: "auto", role: "group", "aria-label": label },
      actionsView(buttons),
    ),
  );
}
