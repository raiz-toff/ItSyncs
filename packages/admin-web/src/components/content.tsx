/** What a file held: its text, or why there is none to show. Never more than text. */
import { bytes } from "@obsidockd/ui";
import type { ReactNode } from "react";
import type { ContentFacts } from "../data/facts.js";
import { CONTENT } from "../words.js";
import { TextDiff } from "./diff.js";
import { Empty } from "./parts.js";

/** More than these are not drawn at once. */
export const MOST_LINES = 2000;

const shownLines = (text: string): { readonly text: string; readonly cut: boolean } => {
  const lines = text.split("\n");
  if (lines.length <= MOST_LINES) return { text, cut: false };
  return { text: lines.slice(0, MOST_LINES).join("\n"), cut: true };
};

/** What the name says it is, such as `png`. */
function typeOf(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1) : null;
}

/** Why there is no text. Null: there is. */
export function noTextWords(content: ContentFacts): string | null {
  switch (content.kind) {
    case "text":
      return null;
    case "binary":
      return CONTENT.binary(typeOf(content.path), bytes(content.sizeBytes));
    case "too-large":
      return CONTENT.tooLarge(bytes(content.sizeBytes));
    case "not-kept":
      return CONTENT.notKept;
    default:
      return content.kind satisfies never;
  }
}

function Cut(): ReactNode {
  return <p className="measure text-sm text-muted-foreground">{CONTENT.cut(MOST_LINES)}</p>;
}

export function ContentText({ content }: { readonly content: ContentFacts }): ReactNode {
  const why = noTextWords(content);
  if (why !== null) return <Empty text={why} />;
  if (content.text === null || content.text === "") return <Empty text={CONTENT.empty} />;
  const { text, cut } = shownLines(content.text);
  return (
    <div className="grid gap-2">
      <section
        aria-label="The text of this version"
        className="overflow-hidden rounded-md border border-border bg-card px-3 py-2 font-mono text-sm break-words whitespace-pre-wrap"
        data-content=""
      >
        {text}
      </section>
      {cut ? <Cut /> : null}
    </div>
  );
}

/** Two texts, line by line. Without two texts it says which one has none. */
export function ContentDiff({
  from,
  to,
  only,
}: {
  readonly from: ContentFacts;
  readonly to: ContentFacts;
  /** Said to a screen reader before a line that only one of them has. */
  readonly only: { readonly from: string; readonly to: string };
}): ReactNode {
  const why = noTextWords(from) ?? noTextWords(to);
  if (why !== null || from.text === null || to.text === null) {
    return <Empty text={why ?? CONTENT.notKept} />;
  }
  if (from.text === to.text) return <Empty text={CONTENT.same} />;
  const [a, b] = [shownLines(from.text), shownLines(to.text)];
  return (
    <div className="grid gap-2">
      <TextDiff server={a.text} copy={b.text} only={only} />
      {a.cut || b.cut ? <Cut /> : null}
    </div>
  );
}
