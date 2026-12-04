/**
 * Keeps a page in step with a tree. The first time it builds the nodes. After that it changes only
 * what changed, so the focus, the scroll position and an opened part stay as the person left them.
 *
 * Like `mount`, it names only the few DOM members it needs, and text is never parsed as markup.
 */
import { type DocumentLike, type ElementLike, eventOf, type MountOptions } from "./dom.js";
import { SVG_NAMESPACE } from "./icons.js";
import { isElement, type VElement, type VNode, type WindowSpec } from "./tree.js";
import { windowRange } from "./window.js";

export interface LiveElement extends ElementLike {
  /** A text node's text. */
  data?: string;
  readonly parentNode: unknown;
  readonly offsetHeight: number;
  readonly clientHeight: number;
  readonly scrollTop: number;
  readonly style: { setProperty(name: string, value: string): void };
  removeAttribute(name: string): void;
  insertBefore(node: never, before: never): unknown;
  removeChild(node: never): unknown;
}

export interface LiveOptions extends MountOptions {
  /** Draws an icon by its name into an element, such as Obsidian's `setIcon`. */
  icon?(element: unknown, name: string): void;
  /** `requestAnimationFrame`. */
  frame(run: () => void): void;
  /** Calls the listener when the element's size changes. Returns a function that ends it. */
  onResize?(element: unknown, listener: () => void): () => void;
}

export interface LiveView {
  /** The node to put in the page. It stays the same for as long as the tree's tag does. */
  readonly node: unknown;
  update(tree: VElement): void;
  stop(): void;
}

interface Live {
  node: VNode;
  readonly dom: LiveElement;
  kids: Live[];
  readonly long: LongList | null;
}

/** What a person can change in the page is set as a property, or the page would ignore it. */
const PROPERTIES = new Set(["checked", "value"]);

/** Children are matched by their `data-key`, and those without one by their place. */
const keyOf = (node: VNode, index: number): string =>
  isElement(node) ? `${node.tag} ${node.attrs["data-key"] ?? `#${index}`}` : `text #${index}`;

const given = (value: unknown): boolean => value !== null && value !== undefined && value !== false;

function setAttr(dom: LiveElement, name: string, value: unknown): void {
  if (PROPERTIES.has(name)) {
    (dom as unknown as Record<string, unknown>)[name] =
      name === "checked" ? value === true : given(value) ? String(value) : "";
  }
  if (!given(value)) dom.removeAttribute(name);
  else dom.setAttribute(name, value === true ? "" : String(value));
}

class Builder {
  readonly doc: DocumentLike;
  readonly options: LiveOptions;

  constructor(doc: DocumentLike, options: LiveOptions) {
    this.doc = doc;
    this.options = options;
  }

  build(node: VNode, svg: boolean): Live {
    if (!isElement(node)) {
      return { node, dom: this.doc.createTextNode(node) as LiveElement, kids: [], long: null };
    }
    const name = node.attrs["data-icon"];
    if (node.tag === "svg" && typeof name === "string" && this.options.icon !== undefined) {
      const dom = this.doc.createElement("span") as LiveElement;
      setAttr(dom, "class", node.attrs.class);
      setAttr(dom, "aria-hidden", "true");
      this.options.icon(dom, name);
      return { node, dom, kids: [], long: null };
    }
    const inSvg = svg || node.tag === "svg";
    const dom = (
      inSvg ? this.doc.createElementNS(SVG_NAMESPACE, node.tag) : this.doc.createElement(node.tag)
    ) as LiveElement;
    for (const [name, value] of Object.entries(node.attrs)) {
      if (given(value)) setAttr(dom, name, value);
    }
    const live: Live = {
      node,
      dom,
      kids: [],
      long: node.rows === undefined ? null : new LongList(this, dom, node.rows),
    };
    if (node.action !== null) {
      const type = eventOf(node);
      dom.addEventListener(type, (event) => this.#act(live, event));
    }
    const kids = node.children.map((child) => this.build(child, inSvg));
    for (const kid of kids) dom.appendChild(kid.dom as never);
    if (live.long === null) live.kids = kids;
    else live.long.start(kids);
    return live;
  }

  #act(live: Live, event: unknown): void {
    const { node } = live;
    if (!isElement(node) || node.action === null) return;
    // A control that says it is off keeps its focus and its reason, and does nothing.
    if (node.attrs["aria-disabled"] === "true") return;
    this.options.onAction(node.action, event);
  }

  /** True when the same DOM node now shows the new tree. */
  patch(live: Live, next: VNode, svg: boolean): boolean {
    const old = live.node;
    if (!isElement(old) || !isElement(next)) {
      if (isElement(old) || isElement(next)) return false;
      if (old !== next) live.dom.data = next;
      live.node = next;
      return true;
    }
    if (old.tag !== next.tag || (old.action === null) !== (next.action === null)) return false;
    if (old.tag === "svg" && this.options.icon !== undefined) {
      if (old.attrs["data-icon"] !== next.attrs["data-icon"]) return false;
      if (old.attrs.class !== next.attrs.class) setAttr(live.dom, "class", next.attrs.class);
      live.node = next;
      return true;
    }
    if ((old.rows === undefined) !== (next.rows === undefined)) return false;
    for (const name of new Set([...Object.keys(old.attrs), ...Object.keys(next.attrs)])) {
      if (old.attrs[name] !== next.attrs[name]) setAttr(live.dom, name, next.attrs[name]);
    }
    live.node = next;
    if (live.long !== null && next.rows !== undefined) live.long.change(next.rows);
    else live.kids = this.#children(live, next.children, svg || next.tag === "svg");
    return true;
  }

  /** Puts the children in the order of the new list, and moves only what has to move. */
  #children(live: Live, next: readonly VNode[], svg: boolean): Live[] {
    const left = new Map(live.kids.map((kid, i) => [keyOf(kid.node, i), kid]));
    const kids = next.map((node, i): Live => {
      const key = keyOf(node, i);
      const found = left.get(key);
      if (found === undefined || !this.patch(found, node, svg)) return this.build(node, svg);
      left.delete(key);
      return found;
    });
    const kept = new Set(kids);
    const stay: Live[] = [];
    for (const kid of live.kids) {
      if (kept.has(kid)) stay.push(kid);
      else {
        live.dom.removeChild(kid.dom as never);
        this.end(kid);
      }
    }
    let at = 0;
    for (const kid of kids) {
      if (stay[at] === kid) {
        at += 1;
        continue;
      }
      const from = stay.indexOf(kid, at);
      if (from >= 0) stay.splice(from, 1);
      live.dom.insertBefore(kid.dom as never, (stay[at]?.dom ?? null) as never);
    }
    return kids;
  }

  end(live: Live): void {
    live.long?.stop();
    for (const kid of live.kids) this.end(kid);
  }
}

/** The rows in view of one long list. The row that has the focus is never taken away. */
class LongList {
  readonly #builder: Builder;
  readonly #list: LiveElement;
  #spec: WindowSpec;
  readonly #rows = new Map<number, Live>();
  #focused: number | null = null;
  #asked = false;
  #ended = false;
  #listens = false;
  #rowHeight = 0;
  #height = 0;
  #endResize: (() => void) | null = null;

  constructor(builder: Builder, list: LiveElement, spec: WindowSpec) {
    this.#builder = builder;
    this.#list = list;
    this.#spec = spec;
  }

  start(first: readonly Live[]): void {
    for (const [i, row] of first.entries()) this.#rows.set(i, row);
    this.#list.addEventListener("focusin", (event) => {
      const target = (
        event as {
          target?: { closest?(q: string): { getAttribute(name: string): string | null } | null };
        }
      ).target;
      const index = target?.closest?.("[data-index]")?.getAttribute("data-index");
      this.#focused = index === undefined || index === null ? null : Number(index);
    });
    this.#list.addEventListener("focusout", () => {
      this.#focused = null;
    });
    this.#ask();
  }

  #ask(): void {
    if (this.#asked) return;
    this.#asked = true;
    this.#builder.options.frame(() => {
      this.#asked = false;
      if (!this.#ended) this.#draw();
    });
  }

  change(spec: WindowSpec): void {
    this.#spec = spec;
    for (const [i, row] of [...this.#rows]) {
      if (i >= spec.count || !this.#builder.patch(row, spec.row(i), false)) this.#drop(i, row);
    }
    this.#ask();
  }

  /** Reads first, then writes: the page is laid out once. */
  #draw(): void {
    const scroller = this.#list.parentNode as LiveElement | null;
    if (scroller === null) return;
    if (!this.#listens) {
      this.#listens = true;
      scroller.addEventListener("scroll", () => this.#ask());
      this.#endResize = this.#builder.options.onResize?.(scroller, () => this.#ask()) ?? null;
    }
    const { count, row } = this.#spec;
    const rowHeight = this.#rows.values().next().value?.dom.offsetHeight ?? this.#rowHeight;
    // Nothing is drawn while a closed part hides the list.
    if (rowHeight === 0) return;
    const range = windowRange({
      top: scroller.scrollTop,
      height: scroller.clientHeight,
      rowHeight,
      count,
    });
    for (const [i, live] of [...this.#rows]) {
      if ((i < range.start || i >= range.end) && i !== this.#focused) this.#drop(i, live);
    }
    const height = rowHeight * count;
    if (this.#rowHeight !== rowHeight || this.#height !== height) {
      this.#rowHeight = rowHeight;
      this.#height = height;
      this.#list.style.setProperty("height", `${height}px`);
      this.#list.setAttribute("data-live", "");
      for (const [i, live] of this.#rows) this.#place(i, live);
    }
    for (let i = range.start; i < range.end; i += 1) {
      if (this.#rows.has(i)) continue;
      const live = this.#builder.build(row(i), false);
      this.#rows.set(i, live);
      this.#place(i, live);
      this.#list.appendChild(live.dom as never);
    }
  }

  #place(index: number, live: Live): void {
    live.dom.style.setProperty("transform", `translateY(${index * this.#rowHeight}px)`);
  }

  #drop(index: number, live: Live): void {
    this.#rows.delete(index);
    this.#list.removeChild(live.dom as never);
    this.#builder.end(live);
  }

  stop(): void {
    this.#ended = true;
    this.#endResize?.();
    for (const live of this.#rows.values()) this.#builder.end(live);
  }
}

export function live(doc: DocumentLike, tree: VElement, options: LiveOptions): LiveView {
  const builder = new Builder(doc, options);
  const root = builder.build(tree, false);
  return {
    node: root.dom,
    update(next) {
      if (!builder.patch(root, next, false)) {
        throw new Error("the outermost element of a tree keeps its tag");
      }
    },
    stop: () => builder.end(root),
  };
}

/**
 * Runs a change as one movement where the browser can, and at once where it can't, or where the
 * person asked for less motion.
 */
export function withTransition(
  host: { startViewTransition?(update: () => void): unknown },
  lessMotion: boolean,
  update: () => void,
): void {
  if (lessMotion || host.startViewTransition === undefined) update();
  else host.startViewTransition(update);
}
