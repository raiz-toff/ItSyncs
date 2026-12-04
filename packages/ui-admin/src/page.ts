/**
 * The frame of every page: skip link, menu, the banner while sync is paused, and the page itself.
 */
import {
  button,
  count,
  h,
  type IconName,
  icon,
  iconButtonView,
  logoInColour,
  plural,
  type Shortcut,
  type VElement,
} from "@obsidockd/ui";
import { type BannerVm, bannerModel, bannerView } from "./alerts.js";
import type { ServerFacts } from "./facts.js";

export const PAGES = ["health", "devices", "vaults", "decisions", "history", "alerts"] as const;
export type PageName = (typeof PAGES)[number];

export interface PageVm {
  readonly appName: string;
  readonly current: PageName;
  readonly menu: readonly {
    readonly name: PageName;
    readonly label: string;
    readonly icon: IconName;
    readonly waiting: string | null;
    readonly number: number;
  }[];
  readonly banner: BannerVm | null;
  readonly footer: string;
}

const MENU: Readonly<Record<PageName, { readonly label: string; readonly icon: IconName }>> = {
  health: { label: "Overview", icon: "layout-dashboard" },
  devices: { label: "Devices", icon: "laptop" },
  vaults: { label: "Vaults", icon: "folder" },
  decisions: { label: "Decisions", icon: "circle-pause" },
  history: { label: "History", icon: "history" },
  alerts: { label: "Alerts", icon: "triangle-alert" },
};

export function pageModel(facts: ServerFacts, current: PageName): PageVm {
  const decisions =
    facts.holds.filter((hold) => hold.state === "pending").length +
    facts.findings.filter((f) => f.state === "held").length;
  return {
    appName: facts.appName,
    current,
    menu: PAGES.map((name) => ({
      name,
      ...MENU[name],
      waiting:
        name === "decisions" && decisions > 0
          ? plural(decisions, "{n} waiting", "{n} waiting")
          : null,
      number: name === "decisions" ? decisions : 0,
    })),
    banner: bannerModel(facts),
    footer: `${facts.appName} is not affiliated with Obsidian.`,
  };
}

export function pageView(vm: PageVm, content: VElement): VElement {
  return h(
    "div",
    { class: "itsyncs-page" },
    h("a", { class: "itsyncs-skip", href: "#main" }, "Skip to content"),
    h(
      "header",
      { class: "itsyncs-side" },
      h(
        "p",
        { class: "itsyncs-brand" },
        h("span", { class: "itsyncs-brand-mark", "aria-hidden": "true" }, logoInColour()),
        h("span", {}, vm.appName),
      ),
      h(
        "nav",
        { "aria-label": "Main" },
        h(
          "ul",
          { class: "itsyncs-menu" },
          vm.menu.map((item) =>
            h(
              "li",
              { "data-page": item.name },
              h(
                "a",
                {
                  href: `#${item.name}`,
                  class: "itsyncs-menu-link",
                  "aria-current": item.name === vm.current ? "page" : null,
                },
                icon(item.icon),
                h("span", {}, item.label),
                item.waiting === null
                  ? null
                  : h(
                      "span",
                      { class: "itsyncs-count" },
                      h("span", { "aria-hidden": "true" }, count(item.number)),
                      h("span", { class: "itsyncs-sr" }, item.waiting),
                    ),
              ),
            ),
          ),
        ),
      ),
      h(
        "div",
        { class: "itsyncs-side-end" },
        iconButtonView(button("Keyboard shortcuts", { kind: "show-shortcuts" }), "keyboard"),
        h("p", { class: "itsyncs-help" }, vm.footer),
      ),
    ),
    h(
      "main",
      { class: "itsyncs-main", id: "main" },
      vm.banner === null ? null : bannerView(vm.banner),
      content,
    ),
  );
}

/** Going somewhere and reading. No shortcut decides, removes or changes anything. */
export const ADMIN_SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", label: "Next line", action: { kind: "next-row" } },
  { keys: "ArrowDown", label: "Next line", action: { kind: "next-row" } },
  { keys: "k", label: "Previous line", action: { kind: "previous-row" } },
  { keys: "ArrowUp", label: "Previous line", action: { kind: "previous-row" } },
  { keys: "g o", label: "Go to Overview", action: { kind: "go-health" } },
  { keys: "g d", label: "Go to Devices", action: { kind: "go-devices" } },
  { keys: "g v", label: "Go to Vaults", action: { kind: "go-vaults" } },
  { keys: "g c", label: "Go to Decisions", action: { kind: "go-decisions" } },
  { keys: "g h", label: "Go to History", action: { kind: "go-history" } },
  { keys: "g a", label: "Go to Alerts", action: { kind: "go-alerts" } },
  { keys: "/", label: "Find a file in History", action: { kind: "find-file" } },
  { keys: "?", label: "Show the shortcuts", action: { kind: "show-shortcuts" } },
];
