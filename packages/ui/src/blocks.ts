/**
 * The parts of a dialog that Obsidian has no control for. The host puts each in the dialog, inside an
 * element of our own class, so that nothing here reaches Obsidian's elements.
 */

import { MORE } from "./device/text.js";
import { icon } from "./icons.js";
import type { NativeBlock } from "./native.js";
import {
  detailsView,
  fileView,
  keyValuesView,
  moreView,
  problemView,
  progressView,
} from "./parts.js";
import { h, type VElement } from "./tree.js";

export type OwnBlock = Exclude<NativeBlock, { readonly kind: "field" | "toggle" }>;

export function isOwnBlock(block: NativeBlock): block is OwnBlock {
  return block.kind !== "field" && block.kind !== "toggle";
}

/** Where the person is. The first sync itself is no step: it needs nothing from them. */
function stepsView(step: number, of: number): VElement {
  return h(
    "p",
    { class: "itsyncs-steps" },
    h("span", { class: "itsyncs-sr" }, `Step ${step} of ${of}`),
    Array.from({ length: of }, (_, i) =>
      h("span", { class: `itsyncs-step${i < step ? " is-done" : ""}`, "aria-hidden": "true" }),
    ),
  );
}

export function blockView(block: OwnBlock): VElement {
  switch (block.kind) {
    case "text":
      return h("p", { class: block.muted ? "itsyncs-reason" : "itsyncs-text" }, block.text);
    case "problem":
      return problemView(block.text);
    case "facts":
      return keyValuesView(block.rows);
    case "points":
      return h(
        "ul",
        { class: "itsyncs-facts" },
        block.lines.map((line) =>
          h("li", {}, icon("check", "itsyncs-tone-good"), h("span", {}, line)),
        ),
      );
    case "files":
      return h(
        "div",
        { class: "itsyncs-body" },
        h(
          "ul",
          { class: "itsyncs-paths" },
          block.paths.map((path) => h("li", { class: "itsyncs-path-row" }, fileView(path))),
        ),
        block.more === null ? null : h("p", { class: "itsyncs-help" }, block.more),
      );
    case "steps":
      return stepsView(block.step, block.of);
    case "progress":
      return progressView(block.progress);
    case "more":
      return moreView(
        block.label,
        block.lines.map((line) => h("p", { class: "itsyncs-text" }, line)),
      );
    case "codes":
      return moreView(MORE.support, detailsView(block.details));
    case "own":
      return block.tree;
    default:
      return block satisfies never;
  }
}
