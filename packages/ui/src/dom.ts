/**
 * Builds DOM nodes from a tree. It names only the few DOM methods it needs, so the package stays
 * free of DOM types and the host passes its own document.
 *
 * Text is added as text nodes and markup is never parsed, so names of files and devices stay text.
 */
import { SVG_NAMESPACE } from "./icons.js";
import { type Action, isElement, type VElement, type VNode } from "./tree.js";

export interface ElementLike {
  setAttribute(name: string, value: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  appendChild(child: never): unknown;
}

export interface DocumentLike {
  createElement(tag: string): ElementLike;
  createElementNS(namespace: string, tag: string): ElementLike;
  createTextNode(text: string): unknown;
}

export interface MountOptions {
  onAction(action: Action, event: unknown): void;
}

const FIELDS = new Set(["input", "select", "textarea"]);

/** A field acts when it is changed, a search field while it is typed in, anything else on a click. */
export function eventOf(node: VElement): "change" | "input" | "click" {
  if (!FIELDS.has(node.tag)) return "click";
  return node.attrs.type === "search" ? "input" : "change";
}

/** The node for a tree. The host puts it in its page, and shows a `dialog` with `showModal()`. */
export function mount(doc: DocumentLike, node: VNode, options: MountOptions): unknown {
  return build(doc, node, options, false);
}

function build(doc: DocumentLike, node: VNode, options: MountOptions, svg: boolean): unknown {
  if (!isElement(node)) return doc.createTextNode(node);
  const inSvg = svg || node.tag === "svg";
  const element = inSvg
    ? doc.createElementNS(SVG_NAMESPACE, node.tag)
    : doc.createElement(node.tag);
  for (const [name, value] of Object.entries(node.attrs)) {
    if (value === null || value === false) continue;
    element.setAttribute(name, value === true ? "" : String(value));
  }
  const action = node.action;
  // A control that says it is off keeps its focus and its reason, and does nothing.
  if (action !== null && node.attrs["aria-disabled"] !== "true") {
    const type = eventOf(node);
    element.addEventListener(type, (event) => options.onAction(action, event));
  }
  for (const child of node.children) {
    element.appendChild(build(doc, child, options, inSvg) as never);
  }
  return element;
}
