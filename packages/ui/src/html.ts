/** Writes a tree as HTML text, for the preview page and for pages a server sends. */
import { isElement, type VNode } from "./tree.js";

const VOID = new Set(["br", "hr", "img", "input", "link", "meta"]);

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function toHtml(node: VNode): string {
  if (!isElement(node)) return escapeHtml(node);
  let open = node.tag;
  for (const [name, value] of Object.entries(node.attrs)) {
    if (value === null || value === false) continue;
    open += value === true ? ` ${name}` : ` ${name}="${escapeHtml(String(value))}"`;
  }
  if (node.action !== null) {
    open += ` data-action="${escapeHtml(node.action.kind)}"`;
    if (node.action.target !== undefined) {
      open += ` data-target="${escapeHtml(node.action.target)}"`;
    }
  }
  if (VOID.has(node.tag)) return `<${open}>`;
  return `<${open}>${node.children.map(toHtml).join("")}</${node.tag}>`;
}
