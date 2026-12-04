/** Differences of two texts by line, and of two names by letter. Small and exact; no library. */

export interface DiffPart {
  readonly kind: "same" | "gone" | "new";
  readonly text: string;
}

/** Longest common subsequence. Above this size the whole of both sides is shown as different. */
const MOST_CELLS = 4_000_000;

function diff(a: readonly string[], b: readonly string[]): DiffPart[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  ) {
    end += 1;
  }
  const left = a.slice(start, a.length - end);
  const right = b.slice(start, b.length - end);
  const same = (text: string): DiffPart => ({ kind: "same", text });
  return [
    ...a.slice(0, start).map(same),
    ...middle(left, right),
    ...a.slice(a.length - end).map(same),
  ];
}

function middle(a: readonly string[], b: readonly string[]): DiffPart[] {
  const gone = (text: string): DiffPart => ({ kind: "gone", text });
  const added = (text: string): DiffPart => ({ kind: "new", text });
  if (a.length * b.length > MOST_CELLS) return [...a.map(gone), ...b.map(added)];
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  const at = (i: number, j: number): number => table[i * width + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const out: DiffPart[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ kind: "same", text: a[i] as string });
      i += 1;
      j += 1;
    } else if (j >= b.length || (i < a.length && at(i + 1, j) >= at(i, j + 1))) {
      out.push(gone(a[i] as string));
      i += 1;
    } else {
      out.push(added(b[j] as string));
      j += 1;
    }
  }
  return out;
}

export function lineDiff(a: string, b: string): readonly DiffPart[] {
  return diff(a.split("\n"), b.split("\n"));
}

/** The letters of a name, with those that differ marked. Neighbours of one kind are one part. */
export function nameDiff(a: string, b: string): readonly DiffPart[] {
  const out: DiffPart[] = [];
  for (const part of diff([...a], [...b])) {
    const last = out.at(-1);
    if (last?.kind === part.kind) out[out.length - 1] = { ...last, text: last.text + part.text };
    else out.push(part);
  }
  return out;
}

export interface DiffRow extends DiffPart {
  readonly key: number;
}

/** Only what differs, with some lines around it. A null stands for lines that are left out. */
export function aroundChanges(parts: readonly DiffPart[], around = 3): readonly (DiffRow | null)[] {
  const keep = parts.map((_, i) =>
    parts.slice(Math.max(0, i - around), i + around + 1).some((p) => p.kind !== "same"),
  );
  const out: (DiffRow | null)[] = [];
  parts.forEach((part, i) => {
    if (keep[i] === true) out.push({ ...part, key: i });
    else if (out.at(-1) !== null) out.push(null);
  });
  return out;
}
