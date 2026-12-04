/** Line differences, and the three-way merge built on them. */

/** Lines `from` to `to` of the old text were replaced by lines `newFrom` to `newTo` of the new one. */
export interface Hunk {
  readonly from: number;
  readonly to: number;
  readonly newFrom: number;
  readonly newTo: number;
}

/** Beyond this many changed lines two texts are not compared. The caller keeps both. */
export const MOST_CHANGES = 2_000;

/** The shortest edit script (Myers), or null when the texts differ by more than `most` lines. */
export function hunksOf(
  a: readonly string[],
  b: readonly string[],
  most = MOST_CHANGES,
): Hunk[] | null {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let endA = a.length;
  let endB = b.length;
  while (endA > head && endB > head && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - head;
  const m = endB - head;
  if (n === 0 && m === 0) return [];
  const limit = Math.min(n + m, most);
  const offset = limit + 1;
  const reach = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= limit && found < 0; d++) {
    trace.push(reach.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const down = reach[offset + k + 1] as number;
      const right = reach[offset + k - 1] as number;
      let x = k === -d || (k !== d && right < down) ? down : right + 1;
      let y = x - k;
      while (x < n && y < m && a[head + x] === b[head + y]) {
        x++;
        y++;
      }
      reach[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return null;
  const steps: Hunk[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const row = trace[d] as Int32Array;
    const at = (k: number): number => row[k + d + 1] as number;
    const k = x - y;
    const fromBelow = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const before = fromBelow ? k + 1 : k - 1;
    const oldX = at(before);
    const oldY = oldX - before;
    steps.push(
      fromBelow
        ? { from: oldX, to: oldX, newFrom: oldY, newTo: oldY + 1 }
        : { from: oldX, to: oldX + 1, newFrom: oldY, newTo: oldY },
    );
    x = oldX;
    y = oldY;
  }
  steps.reverse();
  const out: Hunk[] = [];
  for (const step of steps) {
    const last = out.at(-1);
    if (last !== undefined && last.to === step.from + head && last.newTo === step.newFrom + head) {
      out[out.length - 1] = { ...last, to: step.to + head, newTo: step.newTo + head };
    } else {
      out.push({
        from: step.from + head,
        to: step.to + head,
        newFrom: step.newFrom + head,
        newTo: step.newTo + head,
      });
    }
  }
  return out;
}

const same = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((line, i) => line === b[i]);

/**
 * Both changes in one text, or null when they touch. Two changes with no unchanged line between them
 * touch, even where neither replaces the other's lines: what belongs together is for a person to say.
 */
export function mergeLines(
  base: readonly string[],
  ours: readonly string[],
  theirs: readonly string[],
): string[] | null {
  const left = hunksOf(base, ours);
  const right = hunksOf(base, theirs);
  if (left === null || right === null) return null;
  const out: string[] = [];
  let at = 0;
  let i = 0;
  let j = 0;
  const take = (hunk: Hunk, lines: readonly string[]): void => {
    out.push(...base.slice(at, hunk.from), ...lines.slice(hunk.newFrom, hunk.newTo));
    at = hunk.to;
  };
  while (i < left.length || j < right.length) {
    const l = left[i];
    const r = right[j];
    if (l !== undefined && r !== undefined) {
      const apart = l.to < r.from || r.to < l.from;
      if (!apart) {
        const equal =
          l.from === r.from &&
          l.to === r.to &&
          same(ours.slice(l.newFrom, l.newTo), theirs.slice(r.newFrom, r.newTo));
        if (!equal) return null;
        take(l, ours);
        i++;
        j++;
        continue;
      }
    }
    if (l !== undefined && (r === undefined || l.from < r.from)) {
      take(l, ours);
      i++;
    } else if (r !== undefined) {
      take(r, theirs);
      j++;
    }
  }
  out.push(...base.slice(at));
  return out;
}
