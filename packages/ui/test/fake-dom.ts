/** As much of a page as `live` needs: nodes with attributes, children, sizes and listeners. */
export class FakeElement {
  readonly tag: string;
  readonly attrs: Record<string, string> = {};
  readonly styles: Record<string, string> = {};
  readonly listeners: Record<string, ((event: unknown) => void)[]> = {};
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  data?: string;
  checked?: boolean;
  value?: string;
  offsetHeight = 0;
  clientHeight = 0;
  scrollTop = 0;
  readonly style = {
    setProperty: (name: string, value: string): void => {
      this.styles[name] = value;
    },
  };

  constructor(tag: string) {
    this.tag = tag;
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }

  removeAttribute(name: string): void {
    delete this.attrs[name];
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners[type] = [...(this.listeners[type] ?? []), listener];
  }

  appendChild(child: FakeElement): FakeElement {
    return this.insertBefore(child, null);
  }

  insertBefore(child: FakeElement, before: FakeElement | null): FakeElement {
    child.parentNode?.removeChild(child);
    const at = before === null ? this.children.length : this.children.indexOf(before);
    if (at < 0) throw new Error("the node to come before is not a child");
    this.children.splice(at, 0, child);
    child.parentNode = this;
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    const at = this.children.indexOf(child);
    if (at < 0) throw new Error("the node to remove is not a child");
    this.children.splice(at, 1);
    child.parentNode = null;
    return child;
  }

  fire(type: string, event: unknown = {}): void {
    for (const listener of this.listeners[type] ?? []) listener(event);
  }

  text(): string {
    return this.data ?? this.children.map((c) => c.text()).join("");
  }

  find(tag: string): FakeElement[] {
    return this.children.flatMap((c) => [...(c.tag === tag ? [c] : []), ...c.find(tag)]);
  }
}

/** A document whose rows are 40 high in a list that shows 400, and frames run by hand. */
export function fakePage(): {
  readonly doc: {
    createElement(tag: string): never;
    createElementNS(namespace: string, tag: string): never;
    createTextNode(text: string): never;
  };
  readonly frame: (run: () => void) => void;
  /** Runs what waits for the next frame. Returns how many there were. */
  readonly next: () => number;
} {
  let waiting: (() => void)[] = [];
  const make = (tag: string): never => {
    const node = new FakeElement(tag);
    if (tag === "li") node.offsetHeight = 40;
    if (tag === "div") node.clientHeight = 400;
    return node as never;
  };
  return {
    doc: {
      createElement: make,
      createElementNS: (_, tag) => make(tag),
      createTextNode: (text) => Object.assign(new FakeElement("#text"), { data: text }) as never,
    },
    frame: (run) => {
      waiting.push(run);
    },
    next: () => {
      const now = waiting;
      waiting = [];
      for (const run of now) run();
      return now.length;
    },
  };
}
