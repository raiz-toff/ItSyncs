/** Answers (constitution X): Is my data safe? What do I do? */
import {
  type DiskVm,
  diskModel,
  type StorageFacts,
  type StorageRowVm,
  storageModel,
} from "@obsidockd/ui-admin";
import { type ReactNode, useEffect, useState } from "react";
import { useApp, useFacts } from "../app-state.js";
import { Empty, ListSkeleton, Panel, Problem, Section, StateWords } from "../components/parts.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import type { Read } from "../data/client.js";
import { cn } from "../lib/cn.js";
import { problemWords } from "../refusals.js";
import { LOADING, NOT_HERE, STORAGE } from "../words.js";

const BAR: Readonly<Record<DiskVm["level"], string>> = {
  ok: "bg-primary",
  low: "bg-attention",
  full: "bg-stopped",
};

/** How full the disk is, with the words that say what follows from it. */
export function DiskPanel({ disk }: { readonly disk: DiskVm }): ReactNode {
  return (
    <Panel className="grid gap-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium tabular-nums">{disk.free}</p>
        <Badge {...disk.badge} />
      </div>
      <div
        role="img"
        aria-label={`${Math.round(disk.usedPercent)} per cent of the disk is used`}
        className="h-[8px] overflow-hidden rounded-sm border border-input bg-muted"
      >
        <div
          className={cn("h-full", BAR[disk.level])}
          style={{ width: `${Math.max(1, disk.usedPercent)}%` }}
        />
      </div>
      {disk.level === "ok" ? (
        <p className="measure text-sm text-muted-foreground">{disk.safe}</p>
      ) : (
        <StateWords text={disk} />
      )}
    </Panel>
  );
}

/** The groups of what is kept, each with its size and what it counts. */
export function StorageRows({ rows }: { readonly rows: readonly StorageRowVm[] }): ReactNode {
  return (
    <dl className="rows">
      {rows.map((row) => (
        <div
          key={row.id}
          className={cn(
            "grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 py-2",
            row.id === "total" ? "font-medium" : "",
          )}
        >
          <dt>
            {row.name}
            <span className="measure block text-sm font-normal text-muted-foreground">
              {row.help}
            </span>
          </dt>
          <dd className="text-end tabular-nums">{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * The space of the vaults, asked for again whenever the page was loaded anew. What was shown stays
 * until the new numbers are there, so nothing flickers, and it stays when they did not come.
 */
export function useStorage(): readonly [Read<StorageFacts> | null, () => void] {
  const app = useApp();
  const { client } = app;
  const mark = app.snapshot.facts;
  const [answer, setAnswer] = useState<Read<StorageFacts> | null>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let mine = true;
    void mark;
    void again;
    void client.storage().then((now) => {
      if (mine) setAnswer((was) => (now.kind !== "ok" && was?.kind === "ok" ? was : now));
    });
    return () => {
      mine = false;
    };
  }, [client, mark, again]);
  return [
    answer,
    () => {
      setAnswer(null);
      setAgain((n) => n + 1);
    },
  ];
}

export function StorageSection({
  answer,
  retry,
}: {
  readonly answer: Read<StorageFacts> | null;
  readonly retry: () => void;
}): ReactNode {
  const { disk, server } = useFacts();
  const nameOf = (id: string): string => server.vaults.find((v) => v.id === id)?.name ?? id;
  const known = answer?.kind === "ok" ? answer.value : null;
  const vm = known === null ? null : storageModel(known);
  const space = vm?.disk ?? (disk === null ? null : diskModel(disk));
  return (
    <Section title={STORAGE.title}>
      <div className="grid gap-4 lg:grid-cols-2 lg:gap-8">
        <div className="grid content-start gap-2">
          <h3 className="measure text-sm font-bold text-muted-foreground">{STORAGE.disk}</h3>
          {space === null ? (
            answer === null ? (
              <ListSkeleton label={LOADING.storage} rows={2} />
            ) : (
              <Empty text={NOT_HERE.storage} />
            )
          ) : (
            <DiskPanel disk={space} />
          )}
        </div>
        <div className="grid content-start gap-2">
          {answer === null && vm === null ? (
            <ListSkeleton label={LOADING.storage} rows={3} />
          ) : answer?.kind === "no-answer" ? (
            <Problem
              text={problemWords("cant-load")}
              action={<Button onClick={retry}>{STORAGE.again}</Button>}
            />
          ) : vm === null ? (
            <Empty text={NOT_HERE.storage} />
          ) : (
            <>
              {vm.all === null ? null : (
                <>
                  <h3 className="measure text-sm font-bold text-muted-foreground">{STORAGE.all}</h3>
                  <Panel className="px-4 py-2">
                    <StorageRows rows={vm.all} />
                  </Panel>
                </>
              )}
              {vm.vaults.map((vault) => (
                <div key={vault.id} className="grid gap-2">
                  <h3 className="measure text-sm font-bold text-muted-foreground">
                    Vault &quot;{nameOf(vault.id)}&quot;
                  </h3>
                  <Panel className="px-4 py-2">
                    <StorageRows rows={vault.rows} />
                  </Panel>
                </div>
              ))}
              {vm.vaults.length === 0 ? null : (
                <p className="measure text-sm text-muted-foreground">{vm.note}</p>
              )}
            </>
          )}
        </div>
      </div>
    </Section>
  );
}
