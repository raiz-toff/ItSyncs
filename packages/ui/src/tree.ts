/**
 * The tree every component returns: plain data, no DOM. The same tree becomes HTML text
 * (`html.ts`) or DOM nodes (`dom.ts`), and the accessibility test reads it as it is.
 *
 * Text is only ever a string child, so a file name can never become markup.
 */

/** What a control does. Each surface lists its own kinds. */
export interface Action {
  readonly kind: string;
  /** The path, file, hold or other thing the action is about. */
  readonly target?: string;
}

export type AttrValue = string | number | boolean | null;
export type Attrs = Readonly<Record<string, AttrValue>>;

export interface VElement {
  readonly tag: string;
  readonly attrs: Attrs;
  readonly children: readonly VNode[];
  /** Runs on click, or on change for a field. */
  readonly action: Action | null;
  /** A long list: `children` are its first rows, and the host draws the rest as they are reached. */
  readonly rows?: WindowSpec;
}

export interface WindowSpec {
  readonly count: number;
  readonly row: (index: number) => VElement;
}

export type VNode = VElement | string;
export type Child = VNode | null | readonly Child[];

function flat(children: readonly Child[], out: VNode[]): VNode[] {
  for (const child of children) {
    if (child === null || child === "") continue;
    if (Array.isArray(child)) flat(child as readonly Child[], out);
    else out.push(child as VNode);
  }
  return out;
}

export function h(tag: string, attrs: Attrs = {}, ...children: readonly Child[]): VElement {
  return { tag, attrs, children: flat(children, []), action: null };
}

export function withAction(node: VElement, action: Action): VElement {
  return { ...node, action };
}

export function isElement(node: VNode): node is VElement {
  return typeof node !== "string";
}

/** Every element of a tree with its ancestors, outermost first, in reading order. */
export function* walk(
  node: VNode,
  ancestors: readonly VElement[] = [],
): Generator<{ readonly node: VElement; readonly ancestors: readonly VElement[] }> {
  if (!isElement(node)) return;
  yield { node, ancestors };
  const below = [...ancestors, node];
  for (const child of node.children) yield* walk(child, below);
}

/** All text below a node, as it reads. */
export function textOf(node: VNode): string {
  if (!isElement(node)) return node;
  return node.children.map(textOf).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

const ID_REFS = ["for", "aria-labelledby", "aria-describedby", "aria-controls", "popovertarget"];

/** Prefixes every id and every reference to one, so that one page can hold a component twice. */
export function prefixIds(node: VElement, prefix: string): VElement {
  const attrs: Record<string, AttrValue> = { ...node.attrs };
  if (typeof attrs.id === "string") attrs.id = `${prefix}${attrs.id}`;
  for (const name of ID_REFS) {
    const value = attrs[name];
    if (typeof value === "string") {
      attrs[name] = value
        .split(" ")
        .map((id) => `${prefix}${id}`)
        .join(" ");
    }
  }
  return {
    ...node,
    attrs,
    children: node.children.map((c) => (isElement(c) ? prefixIds(c, prefix) : c)),
  };
}

/** Keeps the first main button of a screen, and makes the others plain. */
export function onePrimary(root: VElement): VElement {
  let found = false;
  const visit = (node: VElement): VElement => {
    const classes = String(node.attrs.class ?? "").split(" ");
    let attrs = node.attrs;
    if (classes.includes("mod-cta")) {
      if (found) attrs = { ...attrs, class: classes.filter((c) => c !== "mod-cta").join(" ") };
      found = true;
    }
    return { ...node, attrs, children: node.children.map((c) => (isElement(c) ? visit(c) : c)) };
  };
  return visit(root);
}
