import { useEffect, useRef, useState } from "react";
import type { Read } from "../data/client.js";

/** An answer that is on its way is null. An answer that comes too late is thrown away. */
export function useRead<T>(
  read: () => Promise<Read<T>>,
): readonly [answer: Read<T> | null, retry: () => void] {
  const [answer, setAnswer] = useState<Read<T> | null>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let mine = true;
    void again;
    setAnswer(null);
    void read().then((a) => (mine ? setAnswer(a) : undefined));
    return () => {
      mine = false;
    };
  }, [read, again]);
  return [answer, () => setAgain((n) => n + 1)];
}

/**
 * A list that comes in pages. The first page is read by itself, and the others when they are asked
 * for. `read` is another function when the list is another one, and then it begins anew.
 *
 * `fresh` is another value when the server may have changed: the first page is then read again
 * without a skeleton in between, so a file a device made shows up. A list the owner went further in
 * stays as it is, and so does one whose new answer did not come.
 */
export function usePages<T>(
  read: (after: string | null) => Promise<Read<T>>,
  nextOf: (page: T) => string | null,
  fresh?: unknown,
): {
  readonly first: Read<T> | null;
  readonly pages: readonly T[];
  readonly more: boolean;
  readonly busy: boolean;
  /** The page that was asked for did not come. */
  readonly missed: boolean;
  readonly retry: () => void;
  readonly loadMore: () => void;
} {
  const [state, setState] = useState<{
    readonly of: typeof read;
    readonly first: Read<T> | null;
    readonly pages: readonly T[];
    readonly busy: boolean;
    readonly missed: boolean;
  }>({ of: read, first: null, pages: [], busy: false, missed: false });
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let mine = true;
    void again;
    const start = { of: read, first: null, pages: [], busy: false, missed: false };
    setState(start);
    void read(null).then((answer) => {
      if (!mine) return;
      setState({ ...start, first: answer, pages: answer.kind === "ok" ? [answer.value] : [] });
    });
    return () => {
      mine = false;
    };
  }, [read, again]);
  const seen = useRef(fresh);
  useEffect(() => {
    if (seen.current === fresh) return;
    seen.current = fresh;
    let mine = true;
    void read(null).then((answer) => {
      if (!mine || answer.kind !== "ok") return;
      setState((now) =>
        now.of !== read || now.busy || now.pages.length > 1 || now.first?.kind !== "ok"
          ? now
          : { ...now, first: answer, pages: [answer.value] },
      );
    });
    return () => {
      mine = false;
    };
  }, [read, fresh]);
  const last = state.pages.at(-1);
  const next = last === undefined ? null : nextOf(last);
  return {
    first: state.of === read ? state.first : null,
    pages: state.pages,
    more: next !== null,
    busy: state.busy,
    missed: state.missed,
    retry: () => setAgain((n) => n + 1),
    loadMore: () => {
      if (next === null || state.busy) return;
      setState((now) => ({ ...now, busy: true, missed: false }));
      void read(next).then((answer) =>
        setState((now) => {
          if (now.of !== read) return now;
          return answer.kind === "ok"
            ? { ...now, busy: false, pages: [...now.pages, answer.value] }
            : { ...now, busy: false, missed: true };
        }),
      );
    },
  };
}
