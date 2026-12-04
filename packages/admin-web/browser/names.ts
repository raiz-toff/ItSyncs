/** What a screen reader gets: the browser's own tree of names and roles. */
import type { Page } from "./chrome.js";

const NAMED = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "radiogroup",
  "switch",
  "slider",
  "menuitem",
  "dialog",
  "alertdialog",
  "table",
  "image",
  "img",
  "progressbar",
  "navigation",
  "listbox",
  "option",
  "Date",
  "InputTime",
]);

interface AxNode {
  readonly ignored: boolean;
  readonly role?: { readonly value: string };
  readonly name?: { readonly value: string };
  readonly properties?: readonly {
    readonly name: string;
    readonly value: { readonly value: unknown };
  }[];
}

export async function unnamed(page: Page): Promise<string[]> {
  const { nodes } = (await page.send("Accessibility.getFullAXTree")) as unknown as {
    nodes: readonly AxNode[];
  };
  const problems: string[] = [];
  let mains = 0;
  for (const n of nodes) {
    if (n.ignored) continue;
    const role = n.role?.value ?? "";
    if (role === "main") mains += 1;
    if (NAMED.has(role) && (n.name?.value ?? "").trim() === "")
      problems.push(`a ${role} has no name`);
  }
  const modal = nodes.some(
    (n) => ["dialog", "alertdialog"].includes(n.role?.value ?? "") && !n.ignored,
  );
  if (mains !== 1 && !modal) problems.push(`${mains} main parts`);
  return problems;
}

/** The rows, cells and headers a table still has, whatever its layout is. */
export async function tableRoles(page: Page): Promise<Readonly<Record<string, number>>> {
  const { nodes } = (await page.send("Accessibility.getFullAXTree")) as unknown as {
    nodes: readonly AxNode[];
  };
  const out: Record<string, number> = {};
  for (const n of nodes) {
    const role = n.role?.value ?? "";
    if (!n.ignored) out[role] = (out[role] ?? 0) + 1;
  }
  return out;
}
