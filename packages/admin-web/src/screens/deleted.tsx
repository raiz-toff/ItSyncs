/** Answers (constitution X): Is my data safe? Can I undo this? */
import { plural } from "@obsidockd/ui";
import {
  bannerModel,
  DELETED,
  DELETED_SORT_WORDS,
  DELETED_SORTS,
  type DeletedFileFacts,
  type DeletedRowVm,
  type DeletedSort,
  deletedRowModel,
  type RestoreSummaryVm,
  restoreSummary,
} from "@obsidockd/ui-admin";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useDeferredValue,
  useId,
  useRef,
  useState,
} from "react";
import { useApp, useFacts } from "../app-state.js";
import {
  Empty,
  ListSkeleton,
  NotFound,
  PageHead,
  Panel,
  Path,
  Problem,
  Time,
} from "../components/parts.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { CheckRow } from "../components/ui/choice.js";
import { SearchField } from "../components/ui/field.js";
import { Icon } from "../components/ui/icon.js";
import { LongList } from "../components/virtual.js";
import type { DeletedPage } from "../data/client.js";
import { hrefOf } from "../lib/route.js";
import { usePages } from "../lib/use-read.js";
import { problemWords } from "../refusals.js";
import { LOADING, NOT_HERE } from "../words.js";

const nextOf = (page: DeletedPage): string | null => page.next;

const SELECT =
  "min-h-target min-w-0 rounded-sm border border-input bg-card px-3 text-base text-foreground shadow-lift";

function Choice<T extends string>({
  label,
  value,
  options,
  onValue,
}: {
  readonly label: string;
  readonly value: T;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly onValue: (value: T) => void;
}): ReactNode {
  const id = useId();
  return (
    <div className="flex min-w-0 items-center gap-2">
      <label htmlFor={id} className="text-sm whitespace-nowrap text-muted-foreground">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(e) => onValue(e.target.value as T)}
        className={SELECT}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

/** What the last restore did: how many came back, which under another name, and which did not. */
function Result({
  summary,
  onClose,
}: {
  readonly summary: RestoreSummaryVm;
  readonly onClose: () => void;
}): ReactNode {
  return (
    <section
      aria-label="Result of the restore"
      data-panel=""
      className="grid gap-4 rounded-md border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Badge {...summary.badge} />
        <Button variant="quiet" onClick={onClose}>
          Close
          <span className="sr-only"> the result</span>
        </Button>
      </div>
      <div className="measure grid gap-2">
        <p className="font-medium">{summary.what}</p>
        <p className="text-muted-foreground">{summary.safe}</p>
        <p className="text-muted-foreground">{summary.todo}</p>
      </div>
      {summary.elsewhere.length === 0 ? null : (
        <div>
          <h2 className="text-sm font-bold">Restored under another name</h2>
          <ul className="rows">
            {summary.elsewhere.map((one) => (
              <li key={one.restoredAs} className="grid gap-1 py-2">
                <span className="text-sm text-muted-foreground">
                  Was: <Path path={one.path} />
                </span>
                <span className="text-sm">
                  Now: <Path path={one.restoredAs} />
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {summary.failed.length === 0 ? null : (
        <div>
          <h2 className="text-sm font-bold">Not restored</h2>
          <ul className="rows">
            {summary.failed.map((one, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: two files may have had one name
              <li key={`${one.path} ${i}`} className="grid gap-1 py-2">
                <Path path={one.path} />
                <span className="measure text-sm text-muted-foreground">{one.why}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function Line({
  row,
  checked,
  off,
  busy,
  onChecked,
  onRestore,
  onKey,
  onShift,
}: {
  readonly row: DeletedRowVm;
  readonly checked: boolean;
  readonly off: string | null;
  readonly busy: boolean;
  readonly onChecked: (on: boolean) => void;
  readonly onRestore: () => void;
  readonly onKey: (e: KeyboardEvent<HTMLDivElement>) => void;
  readonly onShift: (held: boolean) => void;
}): ReactNode {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the keys of a line are extra ways to its own controls
    <div
      data-row=""
      tabIndex={-1}
      onKeyDown={onKey}
      onClickCapture={(e) => onShift(e.shiftKey)}
      className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1 pe-4 hover:bg-hover focus-visible:bg-hover"
    >
      {row.restorable ? (
        // The words of the box are for a screen reader. Its label is wide enough for a finger.
        <CheckRow checked={checked} onChecked={onChecked} className="ps-4 pe-0">
          <span aria-hidden="true" className="block h-px w-[12px]" />
          <span className="sr-only">Select {row.path}</span>
        </CheckRow>
      ) : (
        <span className="flex min-h-target w-[64px] items-center justify-center">
          <Icon name="x" className="text-muted-foreground" />
        </span>
      )}
      <a href={hrefOf("history", row.id)} className="group block min-w-0 py-row">
        <span data-path="" className="block font-medium group-hover:underline">
          <Path path={row.path} />
        </span>
        <span className="measure block text-sm text-muted-foreground">
          Deleted{" "}
          {row.deleted === null ? "at a time that was not recorded" : <Time time={row.deleted} />}{" "}
          by {row.by}, {row.size}
        </span>
        {row.off === null ? null : (
          <span className="measure block text-sm text-attention">{row.off}</span>
        )}
        <span className="sr-only">. Show its history.</span>
      </a>
      <span data-row-action="" className="grid min-w-[92px]">
        {row.restorable ? (
          <Button off={off} busy={busy ? DELETED.restoring(0, 1) : null} onClick={onRestore}>
            Restore
            <span className="sr-only">: {row.path}</span>
          </Button>
        ) : null}
      </span>
    </div>
  );
}

function List({ vault }: { readonly vault: string }): ReactNode {
  const app = useApp();
  const { client } = app;
  const { server } = useFacts();
  const [find, setFind] = useState("");
  const typed = useDeferredValue(find);
  const [sort, setSort] = useState<DeletedSort>("newest");
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [working, setWorking] = useState<{
    readonly ids: ReadonlySet<string>;
    readonly done: number;
  } | null>(null);
  const [summary, setSummary] = useState<RestoreSummaryVm | null>(null);
  const shift = useRef(false);
  const anchor = useRef<number | null>(null);
  const read = useCallback(
    (after: string | null) => client.deleted(vault, typed, sort, after),
    [client, vault, typed, sort],
  );
  const list = usePages<DeletedPage>(read, nextOf, app.snapshot.facts);
  const first = list.first;
  // The field to search in stays where it is while an answer comes, so typing is never cut off.
  const loaded = first?.kind === "ok" ? first.value : null;
  const files = list.pages.flatMap((page) => page.files).filter((file) => !gone.has(file.id));
  const rows = files.map((file) => deletedRowModel(file, server.clock));
  const total = Math.max(files.length, (loaded?.total ?? 0) - gone.size);
  const able = files.filter((file) => file.restorable);
  const picked = able.filter((file) => chosen.has(file.id));
  const paused = bannerModel(server) !== null || loaded?.serving === false;
  const off = paused ? DELETED.paused : null;
  const all = able.length > 0 && picked.length === able.length;

  const toggle = (index: number, on: boolean, range: boolean): void => {
    const from = range && anchor.current !== null ? anchor.current : index;
    const [low, high] = from < index ? [from, index] : [index, from];
    setChosen((was) => {
      const now = new Set(was);
      for (const file of files.slice(low, high + 1)) {
        if (!file.restorable) continue;
        if (on) now.add(file.id);
        else now.delete(file.id);
      }
      return now;
    });
    anchor.current = index;
  };

  const restore = async (some: readonly DeletedFileFacts[]): Promise<void> => {
    if (some.length === 0 || working !== null || paused) return;
    setSummary(null);
    setWorking({ ids: new Set(some.map((file) => file.id)), done: 0 });
    const results = await client.restoreDeleted(vault, some, (done) =>
      setWorking((now) => (now === null ? null : { ...now, done })),
    );
    const back = new Set(results.filter((r) => r.kind !== "not-restored").map((r) => r.id));
    setGone((was) => new Set([...was, ...back]));
    setChosen((was) => new Set([...was].filter((id) => !back.has(id))));
    setWorking(null);
    const told = restoreSummary(results);
    setSummary(told);
    app.say(told.title, told.tone === "good" ? {} : { tone: "attention", ms: null });
  };

  const onKey = (index: number, file: DeletedFileFacts) => (e: KeyboardEvent<HTMLDivElement>) => {
    // The keys are the line's own. A control inside it keeps its keys.
    if (e.target !== e.currentTarget) return;
    if (e.key === " " && file.restorable) {
      e.preventDefault();
      toggle(index, !chosen.has(file.id), e.shiftKey);
    } else if (e.key === "Enter") {
      e.preventDefault();
      app.go("history", file.id);
    }
  };

  return (
    <div className="grid gap-4">
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
        <SearchField label="Find a deleted file" value={find} onValue={setFind} />
        <Choice
          label="Sort by"
          value={sort}
          options={DELETED_SORTS.map((value) => ({ value, label: DELETED_SORT_WORDS[value] }))}
          onValue={setSort}
        />
      </div>
      {summary === null ? null : <Result summary={summary} onClose={() => setSummary(null)} />}
      {first === null ? (
        <ListSkeleton label={LOADING.deleted} rows={6} />
      ) : first.kind === "not-offered" ? (
        <Empty text={NOT_HERE.deleted} />
      ) : first.kind !== "ok" ? (
        <Problem
          text={problemWords("cant-load")}
          action={<Button onClick={list.retry}>Try again</Button>}
        />
      ) : null}
      {loaded !== null && paused ? (
        <p className="measure text-attention">{DELETED.paused}</p>
      ) : null}
      {loaded === null ? null : rows.length === 0 ? (
        <Empty text={find === "" ? DELETED.empty : DELETED.noMatch(find)} />
      ) : (
        <Panel className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border py-1 pe-4">
            <CheckRow
              checked={all ? true : picked.length > 0 ? "indeterminate" : false}
              onChecked={(on) => {
                setChosen(on ? new Set(able.map((file) => file.id)) : new Set());
                anchor.current = null;
              }}
            >
              Select all
              <span className="sr-only"> that are shown</span>
            </CheckRow>
            <p role="status" className="text-sm text-muted-foreground tabular-nums">
              {picked.length === 0
                ? DELETED.count(files.length, total)
                : DELETED.selected(
                    picked.length,
                    picked.reduce((n, file) => n + (file.sizeBytes ?? 0), 0),
                  )}
            </p>
            <Button
              variant={paused ? "plain" : "primary"}
              off={off ?? (picked.length === 0 ? DELETED.chooseFirst : null)}
              busy={
                working !== null && working.ids.size > 1
                  ? DELETED.restoring(working.done, working.ids.size)
                  : null
              }
              onClick={() => void restore(picked)}
            >
              {picked.length === 0
                ? "Restore selected"
                : plural(picked.length, "Restore {n} file", "Restore {n} files")}
            </Button>
          </div>
          <LongList
            label="Deleted files"
            count={rows.length}
            estimate={72}
            keyOf={(i) => rows[i]?.id ?? String(i)}
            row={(i) => {
              const row = rows[i];
              const file = files[i];
              if (row === undefined || file === undefined) return null;
              return (
                <Line
                  row={row}
                  checked={chosen.has(row.id)}
                  off={off ?? (working !== null && !working.ids.has(row.id) ? DELETED.busy : null)}
                  busy={working?.ids.has(row.id) === true && working.ids.size === 1}
                  onChecked={(on) => toggle(i, on, shift.current)}
                  onRestore={() => void restore([file])}
                  onKey={onKey(i, file)}
                  onShift={(held) => {
                    shift.current = held;
                  }}
                />
              );
            }}
          />
        </Panel>
      )}
      {list.more ? (
        <div className="grid gap-2">
          {list.missed ? (
            <p role="alert" className="measure text-sm text-muted-foreground">
              The server gave no answer. What is shown stays. Try again.
            </p>
          ) : null}
          <div>
            <Button busy={list.busy ? LOADING.more : null} onClick={list.loadMore}>
              Show more deleted files
            </Button>
          </div>
        </div>
      ) : null}
      {rows.length === 0 ? null : (
        <p className="measure text-sm text-muted-foreground max-md:hidden">{DELETED.keys}</p>
      )}
    </div>
  );
}

export function Deleted(): ReactNode {
  const app = useApp();
  const { server } = useFacts();
  const vaults = server.vaults;
  const wanted = app.route.id;
  const vault =
    wanted === null ? (vaults[0] ?? null) : (vaults.find((v) => v.id === wanted) ?? null);
  return (
    <>
      <PageHead
        title={DELETED.title}
        lead={DELETED.lead}
        action={
          vaults.length < 2 || vault === null ? null : (
            <Choice
              label="Vault"
              value={vault.id}
              options={vaults.map((v) => ({ value: v.id, label: v.name }))}
              onValue={(id) => app.go("deleted", id)}
            />
          )
        }
      />
      {vault !== null ? (
        <List key={vault.id} vault={vault.id} />
      ) : wanted !== null ? (
        <NotFound what={NOT_HERE.vault} back="All deleted files" href={hrefOf("deleted")} />
      ) : (
        <Empty text={NOT_HERE.noVault} />
      )}
    </>
  );
}
