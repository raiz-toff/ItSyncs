/** Answers (constitution X): Is my data safe? Can I undo this? */
import {
  type HistoryEntryVm,
  type HistoryFacts,
  historyModel,
  relative,
  restoreVersionModel,
} from "@obsidockd/ui";
import type { HistoryFileFacts } from "@obsidockd/ui-admin";
import { type ReactNode, useCallback, useDeferredValue, useState } from "react";
import { questionOf, useApp, useFacts } from "../app-state.js";
import { ContentDiff, ContentText, noTextWords } from "../components/content.js";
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
import { Segments } from "../components/ui/choice.js";
import { SearchField } from "../components/ui/field.js";
import { Icon } from "../components/ui/icon.js";
import { Sheet } from "../components/ui/overlay.js";
import { LongList } from "../components/virtual.js";
import type { FilePage, HistoryPage } from "../data/client.js";
import type { ContentFacts } from "../data/facts.js";
import { cn } from "../lib/cn.js";
import { hrefOf } from "../lib/route.js";
import { usePages, useRead } from "../lib/use-read.js";
import { problemWords } from "../refusals.js";
import { CONTENT, DONE, LOADING, NOT_HERE } from "../words.js";

function NotRead({
  kind,
  retry,
}: {
  readonly kind: "no-answer" | "not-offered";
  readonly retry: () => void;
}): ReactNode {
  return kind === "not-offered" ? (
    <Empty text={NOT_HERE.history} />
  ) : (
    <Problem text={problemWords("cant-load")} action={<Button onClick={retry}>Try again</Button>} />
  );
}

function FileLine({
  file,
  chosen,
}: {
  readonly file: HistoryFileFacts;
  readonly chosen: boolean;
}): ReactNode {
  const { server } = useFacts();
  return (
    <a
      href={hrefOf("history", file.id)}
      data-row=""
      aria-current={chosen ? "true" : undefined}
      className="flex min-h-target items-center gap-3 px-4 py-row hover:bg-accent aria-[current=true]:bg-accent"
    >
      <Icon name={file.deleted ? "trash-2" : "file"} className="text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <Path path={file.path} />
        <span className="block text-sm text-muted-foreground">
          {file.deleted ? "Deleted" : null}
          {file.deleted && file.changedAt !== null ? ", " : null}
          {file.changedAt === null ? null : <Time time={relative(file.changedAt, server.clock)} />}
        </span>
      </span>
    </a>
  );
}

function Entry({
  entry,
  onOpen,
  restore,
}: {
  readonly entry: HistoryEntryVm;
  readonly onOpen: () => void;
  readonly restore: ReactNode;
}): ReactNode {
  return (
    <li
      data-row=""
      tabIndex={-1}
      className="relative grid grid-cols-[20px_minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-1"
    >
      <span className="absolute start-[25px] top-0 bottom-0 border-s border-border" />
      <span className="relative flex size-icon items-center justify-center rounded-full bg-card">
        <Icon
          name={entry.icon}
          size="small"
          className={cn(entry.current ? "text-good" : "text-muted-foreground")}
        />
      </span>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onOpen}
            className="inline-flex min-h-target min-w-target items-center text-start font-medium hover:underline"
          >
            {entry.label}
          </button>
          {entry.current ? <Badge tone="good" icon="circle-check" word="Current" /> : null}
          {entry.gone ? <Badge tone="quiet" icon="x" word="No longer kept" /> : null}
        </div>
        <p className="text-sm text-muted-foreground">
          {entry.time === null ? "Time not recorded" : <Time time={entry.time} />}, {entry.from}
          {entry.size === null ? null : `, ${entry.size}`}
        </p>
      </div>
      <span data-row-action="" className="flex justify-end">
        {restore}
      </span>
    </li>
  );
}

const nextOf = (page: { readonly next: string | null }): string | null => page.next;

/** The way to what is not loaded yet. */
function More({
  list,
  words,
}: {
  readonly list: {
    readonly more: boolean;
    readonly busy: boolean;
    readonly missed: boolean;
    readonly loadMore: () => void;
  };
  readonly words: string;
}): ReactNode {
  if (!list.more) return null;
  return (
    <div className="grid gap-2 py-2">
      {list.missed ? (
        <p role="alert" className="measure text-sm text-muted-foreground">
          The server gave no answer. What is shown stays. Try again.
        </p>
      ) : null}
      <div>
        <Button busy={list.busy ? LOADING.more : null} onClick={list.loadMore}>
          {words}
        </Button>
      </div>
    </div>
  );
}

/** What one version holds, and what differs from the newest one. */
function VersionContent({
  revision,
  newest,
}: {
  readonly revision: string;
  readonly newest: string | null;
}): ReactNode {
  const { client } = useApp();
  const [compare, setCompare] = useState(false);
  const readThis = useCallback(() => client.version(revision), [client, revision]);
  const readNewest = useCallback(
    () =>
      newest === null || !compare
        ? Promise.resolve({ kind: "not-offered" as const })
        : client.version(newest),
    [client, newest, compare],
  );
  const [mine, retry] = useRead<ContentFacts>(readThis);
  const [other, retryOther] = useRead<ContentFacts>(readNewest);
  if (mine === null) return <ListSkeleton label={LOADING.version} rows={4} />;
  if (mine.kind !== "ok") return <NotRead kind={mine.kind} retry={retry} />;
  return (
    <div className="grid gap-3 pt-2">
      {newest === null || noTextWords(mine.value) !== null ? null : (
        <Segments
          label="What is shown"
          value={compare ? "compare" : "text"}
          options={[
            { value: "text", label: "Text" },
            { value: "compare", label: "Compare" },
          ]}
          onValue={(value) => setCompare(value === "compare")}
        />
      )}
      {!compare ? (
        <ContentText content={mine.value} />
      ) : other === null ? (
        <ListSkeleton label={LOADING.current} rows={4} />
      ) : other.kind !== "ok" ? (
        <NotRead kind={other.kind} retry={retryOther} />
      ) : (
        <>
          <p className="measure text-sm text-muted-foreground">{CONTENT.lead}</p>
          <ContentDiff from={mine.value} to={other.value} only={CONTENT.only} />
        </>
      )}
    </div>
  );
}

function Versions({ fileId }: { readonly fileId: string }): ReactNode {
  const app = useApp();
  const { client } = app;
  const read = useCallback(
    (after: string | null) => client.history(fileId, after),
    [client, fileId],
  );
  const list = usePages<HistoryPage>(read, nextOf, app.snapshot.facts);
  const answer = list.first;
  const [shown, setShown] = useState<HistoryEntryVm | null>(null);
  if (answer === null) return <ListSkeleton label={LOADING.versions} rows={6} />;
  // The server knows no such file: the address is wrong, or the file is of another server.
  if (answer.kind === "not-offered") {
    return <NotFound what={NOT_HERE.file} back="All files" href={hrefOf("history")} />;
  }
  if (answer.kind !== "ok") return <NotRead kind={answer.kind} retry={list.retry} />;
  const facts: HistoryFacts = {
    ...answer.value.facts,
    entries: list.pages.flatMap((page) => page.facts.entries),
    moreToLoad: list.more,
  };
  const vm = historyModel(facts);
  const newest = facts.deleted ? null : (facts.entries.find((e) => e.current)?.revision ?? null);
  const restoreOf = (entry: HistoryEntryVm): ReactNode => {
    const b = entry.buttons.find((x) => x.action.kind === "ask-restore-version");
    if (b === undefined) return null;
    const revision = b.action.target ?? "";
    if (!client.offers("restore-version")) return null;
    return (
      <Button
        off={b.off}
        aria-label={`Restore the version of ${entry.time?.exact ?? "a time that was not recorded"}`}
        onClick={() =>
          app.ask(
            questionOf(
              restoreVersionModel(vm.file ?? "this file", entry.time?.exact ?? null, revision),
              () => void app.send([{ kind: "restore-version", target: revision }], DONE.version),
            ),
          )
        }
      >
        Restore
      </Button>
    );
  };
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 pb-2">
        <h2 className="min-w-0 text-md font-bold">
          <Path path={vm.file ?? ""} />
        </h2>
        {vm.deleted ? <Badge tone="quiet" icon="trash-2" word="Deleted" /> : null}
      </div>
      {vm.note === null ? null : <p className="measure pb-2 text-muted-foreground">{vm.note}</p>}
      {vm.empty !== null ? <Empty text={vm.empty.text} /> : null}
      {vm.days.map(({ day, entries }) => (
        <section key={day} aria-label={day} className="pb-4">
          <h3 className="pb-1 text-sm font-bold text-muted-foreground">{day}</h3>
          <Panel>
            <ol>
              {entries.map((entry) => (
                <Entry
                  key={entry.id}
                  entry={entry}
                  onOpen={() => setShown(entry)}
                  restore={restoreOf(entry)}
                />
              ))}
            </ol>
          </Panel>
        </section>
      ))}
      <More list={list} words="Show older versions" />
      <Sheet open={shown !== null} onClose={() => setShown(null)} title={shown?.label ?? ""}>
        <div className="grid gap-2 p-4">
          <p className="measure">{shown?.text}</p>
          <p className="text-muted-foreground">{shown?.time?.exact ?? "Time not recorded"}</p>
          {shown === null || !shown.buttons.some((b) => b.action.kind === "view-version") ? null : (
            <VersionContent
              key={shown.id}
              revision={shown.id}
              newest={shown.current ? null : newest}
            />
          )}
        </div>
      </Sheet>
    </>
  );
}

export function History(): ReactNode {
  const app = useApp();
  const { client } = app;
  const [find, setFind] = useState("");
  const typed = useDeferredValue(find);
  const read = useCallback((after: string | null) => client.files(typed, after), [client, typed]);
  const list = usePages<FilePage>(read, nextOf, app.snapshot.facts);
  const answer = list.first;
  const chosen = app.route.id;
  const files = list.pages.flatMap((page) => page.files);
  return (
    <>
      {chosen === null ? null : (
        <a
          href={hrefOf("history")}
          className="inline-flex min-h-target items-center gap-1 rounded-sm pe-3 text-link lg:hidden"
        >
          <Icon name="chevron-right" className="-scale-x-100 rtl:scale-x-100" />
          All files
        </a>
      )}
      <PageHead
        title="History"
        lead="Putting an earlier version back adds a new version on top. Nothing is removed."
      />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] lg:gap-8">
        <div className={cn("grid content-start gap-4", chosen === null ? "" : "max-lg:hidden")}>
          <SearchField label="Find a file" value={find} onValue={setFind} data-find="" />
          {answer === null ? (
            <ListSkeleton label={LOADING.files} rows={8} />
          ) : answer.kind !== "ok" ? (
            <NotRead kind={answer.kind} retry={list.retry} />
          ) : files.length === 0 ? (
            <Empty
              text={
                find === ""
                  ? "No files yet. A file shows up here when a device has sent it."
                  : `No file matches "${find}". Try a part of its name.`
              }
            />
          ) : (
            <Panel className="overflow-hidden">
              <LongList
                label="Files"
                height="max-h-[64dvh]"
                count={files.length}
                estimate={68}
                keyOf={(i) => files[i]?.id ?? String(i)}
                row={(i) => {
                  const file = files[i];
                  return file === undefined ? null : (
                    <FileLine file={file} chosen={file.id === chosen} />
                  );
                }}
              />
            </Panel>
          )}
          <More list={list} words="Show more files" />
        </div>
        <div className={chosen === null ? "max-lg:hidden" : ""}>
          {chosen === null ? (
            <Empty text="Choose a file to see its versions." />
          ) : (
            <Versions key={chosen} fileId={chosen} />
          )}
        </div>
      </div>
    </>
  );
}
