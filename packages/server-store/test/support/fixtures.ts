/**
 * Data folders as earlier versions of the server wrote them, kept for ever (spec 003, V10). Each is
 * one archive of a whole data folder, with `expected.json` saying what it holds.
 *
 * To add one after a change of a schema, build, then run with the server that still writes the old
 * version:
 *
 *   node packages/server-store/dist/test/support/make-fixture.js packages/server-store/test/fixtures/<name>.tar
 *
 * The folders named `folder-2-*-names` were written by the last server that keyed paths by the
 * stand-in rules (journal 3), with `--names plain`, `--names changed` and `--names clashing`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readTar } from "#src/tar.js";

/** The fixtures are beside the test sources, and the tests run from `dist`. */
const FIXTURES = fileURLToPath(new URL("../../../test/fixtures/", import.meta.url));

export const EXPECTED = "expected.json";

export interface Expected {
  readonly vault: string;
  readonly head: string;
  /** The version each database of the folder carries. */
  readonly versions: Readonly<Record<string, number>>;
  /** The live files: path to the SHA-256 of the content, in hex. */
  readonly files: Readonly<Record<string, string>>;
  readonly deleted: readonly string[];
  readonly revisions: number;
  /** Changes the journal holds and the plain files do not yet. */
  readonly pending: number;
  readonly device: string;
  /**
   * For a folder made to try the key rules (spec 004, rule 13). `stored`: the key each path was
   * stored with. `keys`: the key the real rules give it, written down when the fixture was made, so
   * that it can never change unseen. Both name every path a file or a version ever had.
   */
  readonly stored?: Readonly<Record<string, string>>;
  readonly keys?: Readonly<Record<string, string>>;
  /** Files that share a name under the real rules: which keeps it, and where each other one goes. */
  readonly clashes?: readonly {
    readonly keeps: string;
    readonly from: string;
    readonly to: string;
  }[];
  /** Live paths the real rules refuse. */
  readonly refused?: readonly { readonly path: string; readonly reason: string }[];
  /** Conflict copies: the path of the copy and the key of what it was made of, old and new. */
  readonly copies?: readonly {
    readonly path: string;
    readonly storedKey: string;
    readonly key: string;
  }[];
}

export const fixtureFile = (name: string): string => path.join(FIXTURES, `${name}.tar`);

/** Writes a fixture's data folder into a directory, and returns what it holds. */
export function unpackFixture(name: string, directory: string): Expected {
  let expected: Expected | null = null;
  readTar(fixtureFile(name), (entry) => {
    const pieces: Buffer[] = [];
    entry.read((piece) => pieces.push(Buffer.from(piece)));
    const bytes = Buffer.concat(pieces);
    if (entry.name === EXPECTED) {
      expected = JSON.parse(bytes.toString("utf8")) as Expected;
      return;
    }
    const file = path.join(directory, ...entry.name.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  });
  if (expected === null) throw new Error(`the fixture ${name} has no ${EXPECTED}`);
  return expected;
}
