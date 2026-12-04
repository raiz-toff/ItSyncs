/** Long lists. Only the rows in view are in the page, however many there are. */
import { useVirtualizer, useWindowVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

/** A list longer than this is drawn row by row as it is reached. */
export const WINDOW_FROM = 40;

interface Props {
  readonly count: number;
  readonly estimate: number;
  readonly label: string;
  readonly keyOf: (index: number) => string;
  readonly row: (index: number) => ReactNode;
}

function Body({
  v,
  offset,
  p,
}: {
  readonly v: Virtualizer<Window, Element> | Virtualizer<HTMLElement, Element>;
  readonly offset: number;
  readonly p: Props;
}): ReactNode {
  return (
    <ul
      aria-label={p.label}
      className="relative"
      style={{ height: v.getTotalSize() }}
      data-windowed={p.count}
    >
      {v.getVirtualItems().map((item) => (
        <li
          key={item.key}
          ref={v.measureElement}
          data-index={item.index}
          aria-setsize={p.count}
          aria-posinset={item.index + 1}
          className="absolute inset-x-0 top-0 border-b border-border last:border-b-0"
          style={{ transform: `translateY(${item.start - offset}px)` }}
        >
          {p.row(item.index)}
        </li>
      ))}
    </ul>
  );
}

function PageList(p: Props): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState(0);
  useLayoutEffect(() => {
    const top = box.current?.getBoundingClientRect().top ?? 0;
    setOffset(top + window.scrollY);
  }, []);
  const v = useWindowVirtualizer({
    count: p.count,
    estimateSize: () => p.estimate,
    overscan: 8,
    scrollMargin: offset,
    getItemKey: p.keyOf,
    initialRect: { width: 0, height: 900 },
  });
  return (
    <div ref={box}>
      <Body v={v} offset={offset} p={p} />
    </div>
  );
}

function BoxList(p: Props & { readonly height: string }): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const v = useVirtualizer<HTMLElement, Element>({
    count: p.count,
    estimateSize: () => p.estimate,
    overscan: 8,
    getItemKey: p.keyOf,
    getScrollElement: () => box.current,
    initialRect: { width: 0, height: 900 },
  });
  return (
    <section
      ref={box}
      aria-label={p.label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a box that scrolls must be reached by the keyboard
      tabIndex={0}
      className={`overflow-y-auto ${p.height}`}
      data-scroll=""
    >
      <Body v={v} offset={0} p={p} />
    </section>
  );
}

/** A list in the page, or in a box of its own that scrolls. */
export function LongList({ height, ...p }: Props & { readonly height?: string }): ReactNode {
  if (p.count <= WINDOW_FROM) {
    return (
      <ul aria-label={p.label} className="rows">
        {Array.from({ length: p.count }, (_, i) => (
          <li key={p.keyOf(i)}>{p.row(i)}</li>
        ))}
      </ul>
    );
  }
  return height === undefined ? <PageList {...p} /> : <BoxList {...p} height={height} />;
}
