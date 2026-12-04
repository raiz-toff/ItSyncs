/** Answers (constitution X): Is my data safe? What do I do? Can I undo this? */
import { relative, type StateText } from "@obsidockd/ui";
import { bannerModel } from "@obsidockd/ui-admin";
import { type ReactNode, useCallback, useState } from "react";
import { useApp, useFacts } from "../app-state.js";
import { ContentDiff } from "../components/content.js";
import { NameDiff } from "../components/diff.js";
import {
  Empty,
  ListSkeleton,
  NotFound,
  PageHead,
  Panel,
  Path,
  Problem,
  Row,
  Time,
} from "../components/parts.js";
import { Button } from "../components/ui/button.js";
import { Icon } from "../components/ui/icon.js";
import { LongList } from "../components/virtual.js";
import type { Read } from "../data/client.js";
import type { ConflictFacts, ContentFacts } from "../data/facts.js";
import { hrefOf } from "../lib/route.js";
import { useRead } from "../lib/use-read.js";
import { problemWords, refusalWords } from "../refusals.js";
import { CONFLICT, LOADING, NOT_HERE } from "../words.js";

const DELETE_HELD = "Sync is paused. A conflict can be settled when it goes on.";

function Back(): ReactNode {
  return (
    <a
      href={hrefOf("conflicts")}
      className="inline-flex min-h-target items-center gap-1 rounded-sm pe-3 text-link"
    >
      <Icon name="chevron-right" className="-scale-x-100 rtl:scale-x-100" />
      All conflicts
    </a>
  );
}

/** The texts that came with the list. */
function textsOf({
  path,
  copyPath,
  text,
}: Pick<ConflictFacts, "path" | "copyPath" | "text">): Read<{
  readonly server: ContentFacts;
  readonly copy: ContentFacts;
}> {
  if (text === null) return { kind: "not-offered" };
  const of = (at: string, words: string): ContentFacts => ({
    path: at,
    sizeBytes: new TextEncoder().encode(words).length,
    kind: "text",
    text: words,
  });
  return {
    kind: "ok",
    value: {
      server: of(path, text.server),
      copy: of(copyPath, text.copy),
    },
  };
}

function One({ conflict }: { readonly conflict: ConflictFacts }): ReactNode {
  const app = useApp();
  const { server } = useFacts();
  const [busy, setBusy] = useState<"file" | "copy" | null>(null);
  const [problem, setProblem] = useState<StateText | null>(null);
  const device = conflict.deviceName ?? "a device";
  const { id, path, copyPath, text } = conflict;
  const name = path.slice(path.lastIndexOf("/") + 1);
  const read = useCallback(
    () =>
      text === null
        ? app.client.conflictContents(id)
        : Promise.resolve(textsOf({ path, copyPath, text })),
    [app.client, id, path, copyPath, text],
  );
  const [contents, retry] = useRead(read);
  const paused = bannerModel(server) !== null;
  const off = paused ? DELETE_HELD : null;
  const keep = async (which: "file" | "copy"): Promise<void> => {
    setBusy(which);
    setProblem(null);
    const answer = await app.client.keepConflict(id, which);
    setBusy(null);
    if (answer.kind === "done") {
      const good = answer.outcome === "kept";
      app.say(CONFLICT.done[answer.outcome], good ? {} : { tone: "attention", ms: null });
      if (answer.outcome !== "copy-not-deleted") app.go("conflicts");
      return;
    }
    setProblem(
      answer.kind === "no-answer"
        ? problemWords("connection-lost")
        : (CONFLICT.refused[answer.reason] ?? refusalWords(answer.reason)),
    );
  };
  const ask = (which: "file" | "copy"): void =>
    app.ask({
      title: CONFLICT.title(which, name),
      body: CONFLICT.body(which, device),
      safe: "Cancel",
      act: CONFLICT.act(which),
      destructive: true,
      run: () => void keep(which),
    });
  return (
    <>
      <Back />
      <PageHead title={name} lead={CONFLICT.safe} />
      <div className="grid gap-4">
        <Panel>
          <NameDiff
            from={{ label: "File", name: conflict.path, about: "The file as it is now." }}
            to={{
              label: "Conflict copy",
              name: conflict.copyPath,
              about: (
                <>
                  The version from {device}
                  {conflict.madeAt === null ? null : (
                    <>
                      , <Time time={relative(conflict.madeAt, server.clock)} />
                    </>
                  )}
                </>
              ),
            }}
          />
        </Panel>
        {contents === null ? (
          <ListSkeleton label={LOADING.texts} rows={4} />
        ) : contents.kind === "ok" ? (
          <ContentDiff from={contents.value.server} to={contents.value.copy} only={CONFLICT.only} />
        ) : contents.kind === "not-offered" ? (
          <Empty text={CONFLICT.binary} />
        ) : (
          <Problem
            text={problemWords("cant-load")}
            action={<Button onClick={retry}>Try again</Button>}
          />
        )}
        {problem === null ? null : <Problem text={problem} />}
        {app.client.offers("keep-conflict") ? (
          <>
            <p className="measure text-sm text-muted-foreground">{CONFLICT.other}</p>
            {off === null ? null : <p className="measure text-attention">{off}</p>}
            <div className="flex flex-wrap gap-2">
              <Button
                off={off ?? (busy === "copy" ? CONFLICT.working : null)}
                busy={busy === "file" ? CONFLICT.working : null}
                onClick={() => ask("file")}
              >
                {CONFLICT.keepFile}
              </Button>
              <Button
                off={off ?? (busy === "file" ? CONFLICT.working : null)}
                busy={busy === "copy" ? CONFLICT.working : null}
                onClick={() => ask("copy")}
              >
                {CONFLICT.keepCopy}
              </Button>
            </div>
          </>
        ) : (
          <p className="measure text-muted-foreground">{CONFLICT.byHand}</p>
        )}
      </div>
    </>
  );
}
export function Conflicts(): ReactNode {
  const app = useApp();
  const { conflicts, server } = useFacts();
  const list = conflicts ?? [];
  const one = list.find((c) => c.id === app.route.id);
  if (one !== undefined) return <One key={one.id} conflict={one} />;
  if (app.route.id !== null) {
    return (
      <>
        <PageHead title="Conflicts" />
        <NotFound what={NOT_HERE.conflict} back="All conflicts" href={hrefOf("conflicts")} />
      </>
    );
  }
  return (
    <>
      <PageHead title="Conflicts" lead={list.length === 0 ? null : CONFLICT.lead} />
      {conflicts === null ? (
        <Empty text={CONFLICT.notListed} />
      ) : list.length === 0 ? (
        <Empty text={CONFLICT.empty} />
      ) : (
        <Panel>
          <LongList
            label="Conflicts"
            count={list.length}
            estimate={68}
            keyOf={(i) => list[i]?.id ?? String(i)}
            row={(i) => {
              const c = list[i];
              if (c === undefined) return null;
              return (
                <Row
                  as="div"
                  icon="files"
                  iconTone="info"
                  title={<Path path={c.path} />}
                  sub={`Conflict copy from ${c.deviceName ?? "a device"}`}
                  end={
                    c.madeAt === null ? (
                      "Time not recorded"
                    ) : (
                      <Time time={relative(c.madeAt, server.clock)} />
                    )
                  }
                  open={() => app.go("conflicts", c.id)}
                />
              );
            }}
          />
        </Panel>
      )}
    </>
  );
}
