/** Unified diff views with sign prefix, screen-reader prefix, and semantic highlight. */
import { plural } from "@obsidockd/ui";
import type { ReactNode } from "react";
import { cn } from "../lib/cn.js";
import { aroundChanges, lineDiff, nameDiff } from "../lib/diff.js";
import { Path } from "./parts.js";

const SIGN = {
  same: { sign: " ", word: "", look: "" },
  gone: { sign: "−", word: "Only in the file: ", look: "bg-stopped-soft" },
  new: { sign: "+", word: "Only in the conflict copy: ", look: "bg-good-soft" },
} as const;

export function TextDiff({
  server,
  copy,
  only = { from: SIGN.gone.word, to: SIGN.new.word },
}: {
  readonly server: string;
  readonly copy: string;
  readonly only?: { readonly from: string; readonly to: string };
}): ReactNode {
  const words = { same: "", gone: only.from, new: only.to };
  const rows = aroundChanges(lineDiff(server, copy));
  return (
    <section
      aria-label="What differs"
      className="overflow-hidden rounded-lg border border-border bg-card font-mono text-sm shadow-lift"
    >
      <ul>
        {rows.map((row, i) =>
          row === null ? (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: a gap has no other name
              key={`gap-${i}`}
              className="border-y border-border bg-muted px-3 py-1 text-xs text-muted-foreground"
            >
              Lines that are the same
            </li>
          ) : (
            <li
              key={row.key}
              className={cn(
                "grid grid-cols-[16px_minmax(0,1fr)] gap-x-2 px-3 py-1",
                SIGN[row.kind].look,
              )}
              data-diff={row.kind}
            >
              <span aria-hidden="true" className="select-none">
                {SIGN[row.kind].sign}
              </span>
              <span className="min-h-[1.5em] break-words whitespace-pre-wrap">
                {words[row.kind] === "" ? null : <span className="sr-only">{words[row.kind]}</span>}
                {row.text}
              </span>
            </li>
          ),
        )}
      </ul>
    </section>
  );
}

function Marked({
  parts,
  kind,
}: {
  readonly parts: ReturnType<typeof nameDiff>;
  readonly kind: "gone" | "new";
}): ReactNode {
  return (
    <span className="font-mono text-sm break-words" dir="ltr">
      {parts
        .filter((p) => p.kind === "same" || p.kind === kind)
        .map((p, i) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one name have no other name
            key={i}
            className={p.kind === "same" ? "" : cn("rounded-xs px-1 underline", SIGN[p.kind].look)}
          >
            {p.text}
          </span>
        ))}
    </span>
  );
}

export function NameDiff({
  from,
  to,
}: {
  readonly from: { readonly label: string; readonly name: string; readonly about: ReactNode };
  readonly to: { readonly label: string; readonly name: string; readonly about: ReactNode };
}): ReactNode {
  const parts = nameDiff(from.name, to.name);
  return (
    <dl className="rows">
      {(
        [
          ["gone", from],
          ["new", to],
        ] as const
      ).map(([kind, side]) => (
        <div key={kind} className="grid gap-1 px-4 py-3 sm:grid-cols-[128px_minmax(0,1fr)]">
          <dt className="text-sm font-semibold text-muted-foreground">{side.label}</dt>
          <dd className="grid gap-1">
            <Marked parts={parts} kind={kind} />
            <span className="measure text-sm text-muted-foreground">{side.about}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function DiffNames({
  gone = [],
  moreGone = 0,
  changed = [],
  moreChanged = 0,
  kept,
}: {
  readonly gone?: readonly string[];
  readonly moreGone?: number;
  readonly changed?: readonly string[];
  readonly moreChanged?: number;
  readonly kept: number;
}): ReactNode {
  const list = (names: readonly string[], kind: "gone" | "changed", more: number): ReactNode => (
    <ul aria-label={kind === "gone" ? "Files that go" : "Files that change"}>
      {names.map((name) => (
        <li key={name} className="grid grid-cols-[16px_minmax(0,1fr)] gap-x-2 py-1">
          <span aria-hidden="true" className={kind === "gone" ? "text-stopped" : "text-info"}>
            {kind === "gone" ? "−" : "±"}
          </span>
          <Path path={name} />
        </li>
      ))}
      {more === 0 ? null : (
        <li className="ps-8 py-1 text-sm text-muted-foreground">
          {plural(more, "and {n} more file", "and {n} more files")}
        </li>
      )}
    </ul>
  );
  return (
    <div className="mt-4 rounded-md border border-border bg-muted px-3 py-2">
      {gone.length === 0 ? null : list(gone, "gone", moreGone)}
      {changed.length === 0 ? null : list(changed, "changed", moreChanged)}
      {kept === 0 ? null : (
        <p className="py-1 text-sm text-muted-foreground">
          {plural(kept, "{n} other file stays as it is.", "{n} other files stay as they are.")}
        </p>
      )}
    </div>
  );
}
