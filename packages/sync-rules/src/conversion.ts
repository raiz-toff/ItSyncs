/**
 * The conversion of data stored under the stand-in rules (specs/004-path-rules, rule 13). Pure: it
 * reads the stored paths and says what a store must write.
 */
import { endingOf } from "./copy-names.js";
import { KEY_RULES, type KeyChange, keyChange, pathKey } from "./path-key.js";
import { type PathProblem, pathProblem } from "./paths.js";

export interface ConvertedPath extends KeyChange {
  readonly path: string;
}

export interface KeyClash {
  /** The one key these files now have. */
  readonly key: string;
  /** The first of them in the order given. It keeps its path. */
  readonly keeps: string;
  /**
   * The others, each with a free path beside it, like `Strasse (same name 2).md`. The store makes
   * each an ordinary move in its journal, so every device sees it as a rename, and tells the owner.
   */
  readonly moves: readonly { readonly from: string; readonly to: string }[];
}

export interface KeyConversion {
  /** The rules the new keys are of. The store records this when the conversion is done. */
  readonly rules: typeof KEY_RULES;
  /** Every path whose stored key changes, in the order given. For all others nothing is written. */
  readonly changed: readonly ConvertedPath[];
  /** Paths that were several files and now have one key. No content is merged or dropped. */
  readonly clashes: readonly KeyClash[];
  /**
   * Paths the stand-in took and these rules refuse. Each file stays stored and readable, its key is
   * converted like any other, and the owner is told: a device will not take the name until it is
   * changed.
   */
  readonly refused: readonly { readonly path: string; readonly problem: PathProblem }[];
}

/**
 * What to do with the live paths of one vault, given oldest first. A path of a deleted file is not
 * part of this: its stored key is simply `pathKey` of its path.
 */
export function planKeyConversion(livePaths: readonly string[]): KeyConversion {
  const changed: ConvertedPath[] = [];
  const refused: { path: string; problem: PathProblem }[] = [];
  const byKey = new Map<string, string[]>();
  for (const path of livePaths) {
    const change = keyChange(path);
    if (change.changed) changed.push({ path, ...change });
    const problem = pathProblem(path);
    if (problem !== null) refused.push({ path, problem });
    const list = byKey.get(change.after);
    if (list === undefined) byKey.set(change.after, [path]);
    else list.push(path);
  }
  const taken = new Set(byKey.keys());
  const clashes: KeyClash[] = [];
  for (const [key, paths] of byKey) {
    if (paths.length < 2) continue;
    const moves: { from: string; to: string }[] = [];
    for (const from of paths.slice(1)) {
      const slash = from.lastIndexOf("/");
      const name = from.slice(slash + 1);
      const ending = endingOf(name);
      const stem = name.slice(0, name.length - ending.length);
      for (let count = 2; ; count++) {
        const to = `${from.slice(0, slash + 1)}${stem} (same name ${count})${ending}`;
        if (taken.has(pathKey(to))) continue;
        taken.add(pathKey(to));
        moves.push({ from, to });
        break;
      }
    }
    clashes.push({ key, keeps: paths[0] as string, moves });
  }
  return { rules: KEY_RULES, changed, clashes, refused };
}
