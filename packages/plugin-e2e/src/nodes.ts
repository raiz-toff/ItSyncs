/** The few parts of the DOM the plugin's screens call. Nothing is drawn. */
export class FakeNode {
  readonly tag: string;
  readonly attrs = new Map<string, string>();
  children: FakeNode[] = [];
  readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  data = "";
  readonly style = { setProperty: (): void => {} };
  readonly offsetHeight = 44;
  readonly clientHeight = 440;
  readonly scrollTop = 0;
  parentNode: FakeNode | null = null;

  constructor(tag: string) {
    this.tag = tag;
  }

  get textContent(): string {
    return this.data + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value: string | null) {
    this.children = [];
    this.data = value ?? "";
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  addEventListener(type: string, run: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), run]);
  }

  appendChild(child: FakeNode): FakeNode {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: FakeNode, before: FakeNode | null): FakeNode {
    const at = before === null ? this.children.length : this.children.indexOf(before);
    child.parentNode = this;
    this.children.splice(at, 0, child);
    return child;
  }

  removeChild(child: FakeNode): void {
    this.children.splice(this.children.indexOf(child), 1);
  }

  replaceChildren(): void {
    this.children = [];
    this.data = "";
  }

  querySelectorAll(): FakeNode[] {
    return [];
  }

  closest(query: string): FakeNode | null {
    const name = /^\[(.+)\]$/.exec(query)?.[1] ?? "";
    if (this.attrs.has(name)) return this;
    return this.parentNode?.closest(query) ?? null;
  }

  focus(): void {}

  /** This node and everything in it. */
  all(): FakeNode[] {
    return [this, ...this.children.flatMap((child) => child.all())];
  }

  raise(type: string, event: object = {}): void {
    for (const run of this.listeners.get(type) ?? []) {
      run({ target: this, preventDefault: () => {}, ...event });
    }
  }
}

export class FakeDocument extends FakeNode {
  visibilityState = "visible";
  readonly activeElement: FakeNode | null = null;

  constructor() {
    super("#document");
  }

  createElement(tag: string): FakeNode {
    return new FakeNode(tag);
  }

  createElementNS(_namespace: string, tag: string): FakeNode {
    return new FakeNode(tag);
  }

  createTextNode(text: string): FakeNode {
    const node = new FakeNode("#text");
    node.data = text;
    return node;
  }

  createDocumentFragment(): FakeNode {
    return new FakeNode("#fragment");
  }
}
