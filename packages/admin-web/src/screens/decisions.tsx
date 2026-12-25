/** Answers (constitution X): Is my data safe? What do I do? Can I undo this? */
import { count, plural } from "@obsidockd/ui";
import {
  acceptHoldModel,
  useAllModel as allDiskModel,
  bannerModel,
  type DeleteGroupVm,
  decisionsModel,
  type FindingVm,
} from "@obsidockd/ui-admin";
import { type ReactNode, useMemo, useState } from "react";
import { questionOf, useApp, useFacts } from "../app-state.js";
import { DiffNames } from "../components/diff.js";
import {
  Empty,
  PageHead,
  Panel,
  Path,
  Row,
  Rows,
  Section,
  StateWords,
  Time,
} from "../components/parts.js";
import { Badge, TONE_TEXT } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { CheckRow } from "../components/ui/choice.js";
import { Progress } from "../components/ui/feedback.js";
import { Icon } from "../components/ui/icon.js";
import { Sheet } from "../components/ui/overlay.js";
import { LongList } from "../components/virtual.js";
import { type Kind, kindsOf } from "../lib/decide.js";
import { DECIDE, DONE, OLDER_SERVER, partly, UNDO } from "../words.js";

/** The names in a question: the first ones, and how many more there are. */
const NAMES_SHOWN = 5;

function GroupSheet({
  group,
  onClose,
}: {
  readonly group: DeleteGroupVm | null;
  readonly onClose: () => void;
}): ReactNode {
  const app = useApp();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [last, setLast] = useState(group?.id ?? null);
  if (group !== null && group.id !== last) {
    setLast(group.id);
    setChosen(new Set());
  }
  if (group === null) {
    return (
      <Sheet open={false} onClose={onClose} title="">
        {null}
      </Sheet>
    );
  }
  const pending = group.state === "pending";
  const off = group.buttons[0]?.off ?? null;
  const picked = group.files.filter((f) => chosen.has(f.holdId) && !app.waiting.has(f.holdId));
  const some = picked.length > 0;
  const files = some ? picked : group.files;
  const n = files.length;
  const all = picked.length === group.files.length;
  const restore = (): void => {
    onClose();
    void app.send(
      files.map((f) => ({ kind: "restore-hold" as const, target: f.holdId })),
      DONE.restored(n),
    );
  };
  const askDelete = (): void => {
    app.ask({
      ...questionOf(acceptHoldModel(n, group.id), () => {
        onClose();
        app.sendLater(
          UNDO.deleting(n),
          files.map((f) => f.holdId),
          files.map((f) => ({ kind: "accept-hold" as const, target: f.holdId })),
          DONE.deleted(n),
        );
      }),
      more: (
        <DiffNames
          gone={files.slice(0, NAMES_SHOWN).map((f) => f.path)}
          moreGone={Math.max(0, n - NAMES_SHOWN)}
          kept={group.files.length - n}
        />
      ),
    });
  };
  return (
    <Sheet
      open
      onClose={onClose}
      title={group.title}
      footer={
        pending ? (
          <div className="grid gap-2">
            <p role="status" className="text-sm text-muted-foreground">
              {some
                ? plural(n, "For the {n} selected file", "For the {n} selected files")
                : plural(n, "For this file", "For all {n} files")}
            </p>
            <Button variant="primary" off={off} onClick={restore}>
              {some
                ? plural(n, "Restore {n} file", "Restore {n} files")
                : plural(n, "Restore the file", "Restore the files")}
            </Button>
            <Button
              onClick={() => {
                onClose();
                app.say(DECIDE.later, { tone: "quiet" });
              }}
            >
              Decide later
            </Button>
          </div>
        ) : undefined
      }
    >
      <div className="grid gap-4 p-4">
        <StateWords text={group} />
        {off === null ? null : <p className="measure text-attention">{off}</p>}
      </div>
      {group.selection === null ? null : (
        <div className="flex flex-wrap items-center justify-between border-y border-border pe-4">
          <CheckRow
            checked={all ? true : some ? "indeterminate" : false}
            onChecked={(on) =>
              setChosen(on ? new Set(group.files.map((f) => f.holdId)) : new Set())
            }
          >
            Select all
          </CheckRow>
          <p role="status" className="text-sm text-muted-foreground tabular-nums">
            {some ? `${count(picked.length)} selected` : "None selected"}
          </p>
        </div>
      )}
      <LongList
        label="Files"
        height="max-h-[40dvh]"
        count={group.files.length}
        estimate={44}
        keyOf={(i) => group.files[i]?.holdId ?? String(i)}
        row={(i) => {
          const file = group.files[i];
          if (file === undefined) return null;
          return group.selection === null ? (
            <p className="flex min-h-target items-center px-4">
              <Path path={file.path} />
            </p>
          ) : (
            <CheckRow
              checked={chosen.has(file.holdId)}
              onChecked={(on) =>
                setChosen((was) => {
                  const now = new Set(was);
                  if (on) now.add(file.holdId);
                  else now.delete(file.holdId);
                  return now;
                })
              }
            >
              <Path path={file.path} />
            </CheckRow>
          );
        }}
      />
      {pending ? (
        <div className="mt-8 grid gap-2 border-t border-border p-4">
          <h3 className="font-bold">Delete instead</h3>
          <p className="measure text-muted-foreground">
            Devices then remove the files. You are asked once more before that.
          </p>
          <div>
            <Button variant="removes" off={off} onClick={askDelete} data-removes="">
              {some
                ? plural(n, "Delete {n} file…", "Delete {n} files…")
                : plural(n, "Delete the file…", "Delete the files…")}
            </Button>
          </div>
        </div>
      ) : null}
    </Sheet>
  );
}

/** One request of one device: what it names, and beside it the two things to do. */
function Group({
  group,
  primary,
  onOpen,
}: {
  readonly group: DeleteGroupVm;
  readonly primary: boolean;
  readonly onOpen: () => void;
}): ReactNode {
  const app = useApp();
  const main = group.buttons[0];
  const leaving = group.files.filter((f) => app.waiting.has(f.holdId)).length;
  const n = group.files.length;
  const more = group.folders.length - 3;
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-3 p-4 sm:grid-cols-[auto_minmax(0,1fr)_148px]">
      <Icon name="circle-pause" className="text-attention" />
      <div className="min-w-0">
        <h3 className="measure font-bold">{group.title}</h3>
        <p className="measure text-sm text-muted-foreground">
          {group.folders.slice(0, 3).join(", ")}
          {more > 0 ? plural(more, ", and {n} more folder", ", and {n} more folders") : ""}
        </p>
        {group.time === null ? null : (
          <p className="text-sm text-muted-foreground">
            <Time time={group.time} />
          </p>
        )}
      </div>
      <div
        data-row-action=""
        className="grid content-start gap-2 max-sm:col-start-2 sm:col-start-3"
      >
        {group.progress !== null ? (
          <Progress {...group.progress} />
        ) : leaving > 0 ? (
          <p role="status" className="text-sm text-muted-foreground">
            {UNDO.deleting(leaving)}
          </p>
        ) : (
          <>
            <Button variant={primary ? "primary" : "plain"} onClick={onOpen}>
              Look at files
              <span className="sr-only">: {group.title}</span>
            </Button>
            {main === undefined ? null : (
              <Button
                off={main.off}
                onClick={() =>
                  void app.send(
                    group.files.map((f) => ({ kind: "restore-hold" as const, target: f.holdId })),
                    DONE.restored(n),
                  )
                }
              >
                Restore
                <span className="sr-only">
                  : {main.label}, {group.title}
                </span>
              </Button>
            )}
          </>
        )}
      </div>
    </li>
  );
}

const FEW = 5;

function FindingSheet({
  finding,
  onClose,
}: {
  readonly finding: FindingVm | null;
  readonly onClose: () => void;
}): ReactNode {
  const app = useApp();
  const use = finding?.buttons.find((b) => b.action.kind === "use-disk-version");
  const restore = finding?.buttons.find((b) => b.action.kind === "restore-file");
  const remove = finding?.buttons.find((b) => b.action.kind === "web-delete");
  const send = (kind: "use-disk-version" | "restore-file", words: string): void => {
    if (finding === null) return;
    onClose();
    void app.send([{ kind, target: finding.id }], words);
  };
  return (
    <Sheet
      open={finding !== null}
      onClose={onClose}
      title={finding?.title ?? ""}
      footer={
        restore !== undefined ? (
          <div className="grid gap-2">
            <p className="text-sm text-muted-foreground">
              Puts the newest version back in the folder.
            </p>
            <Button
              variant="primary"
              off={restore.off ?? (app.client.offers("restore-file") ? null : OLDER_SERVER)}
              onClick={() => send("restore-file", DONE.missing)}
            >
              {restore.label}
            </Button>
          </div>
        ) : use !== undefined ? (
          <Button
            variant="primary"
            className="w-full"
            off={use.off}
            onClick={() => send("use-disk-version", DONE.disk(1))}
          >
            {use.label}
          </Button>
        ) : undefined
      }
    >
      {finding === null ? null : (
        <div className="grid gap-4 p-4">
          <p>
            <Path path={finding.path} />
          </p>
          <StateWords text={finding} />
          {use?.off === null || use === undefined ? null : (
            <p className="measure text-muted-foreground">{use.off}</p>
          )}
          <p className="text-sm text-muted-foreground">
            Vault &quot;{finding.vault}&quot;, found <Time time={finding.time} />
          </p>
          {remove === undefined ? null : (
            <div className="mt-8 grid gap-2 border-t border-border pt-4">
              <h3 className="font-bold">Delete instead</h3>
              <p className="measure text-muted-foreground">
                The file is then deleted on every device. You are asked once more before that.
              </p>
              <div>
                <Button
                  variant="removes"
                  data-removes=""
                  off={remove.off ?? (app.client.offers("web-delete") ? null : OLDER_SERVER)}
                  onClick={() =>
                    app.ask({
                      ...questionOf(acceptHoldModel(1, finding.id), () => {
                        onClose();
                        app.sendLater(
                          UNDO.deleting(1),
                          [finding.id],
                          [{ kind: "web-delete", target: finding.id }],
                          DONE.deleted(1),
                        );
                      }),
                      more: <DiffNames gone={[finding.path]} moreGone={0} kept={0} />,
                    })
                  }
                >
                  Delete the file…
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </Sheet>
  );
}

function ManySheet({
  kind,
  onClose,
  onPick,
}: {
  readonly kind: Kind | null;
  readonly onClose: () => void;
  readonly onPick: (finding: FindingVm) => void;
}): ReactNode {
  return (
    <Sheet
      open={kind !== null}
      onClose={onClose}
      title={kind === null ? "" : `${kind.first.title}, ${count(kind.list.length)}`}
    >
      {kind === null ? null : (
        <>
          <p className="measure p-4 text-muted-foreground">{kind.first.line}</p>
          <LongList
            label={kind.first.title}
            height="max-h-[70dvh]"
            count={kind.list.length}
            estimate={44}
            keyOf={(i) => kind.list[i]?.id ?? String(i)}
            row={(i) => {
              const f = kind.list[i];
              return f === undefined ? null : (
                <button
                  type="button"
                  onClick={() => onPick(f)}
                  className="flex min-h-target w-full items-center px-4 text-start hover:bg-hover"
                >
                  <Path path={f.path} />
                </button>
              );
            }}
          />
        </>
      )}
    </Sheet>
  );
}

export function Decisions(): ReactNode {
  const app = useApp();
  const { server } = useFacts();
  const vm = useMemo(() => decisionsModel(server), [server]);
  const kinds = useMemo(() => kindsOf([...vm.heldFindings, ...vm.findings]), [vm]);
  const waiting = useMemo(
    () => [...vm.waiting].sort((a, b) => b.files.length - a.files.length),
    [vm],
  );
  const [group, setGroup] = useState<string | null>(null);
  const [finding, setFinding] = useState<FindingVm | null>(null);
  const [many, setMany] = useState<string | null>(null);
  const paused = bannerModel(server) !== null;
  const open = [...vm.waiting, ...vm.decided].find((g) => g.id === group) ?? null;
  const held = kinds.filter((k) => k.first.state === "held");
  const askAll = (kind: Kind): void => {
    const usable = kind.list.filter((f) =>
      f.buttons.some((b) => b.action.kind === "use-disk-version" && b.off === null),
    );
    const model = allDiskModel(usable.length);
    app.ask({
      ...questionOf(
        model,
        () =>
          void app.send(
            usable.map((f) => ({ kind: "use-disk-version" as const, target: f.id })),
            usable.length === kind.list.length
              ? DONE.disk(usable.length)
              : partly(usable.length, kind.list.length),
          ),
      ),
      more: (
        <DiffNames
          changed={usable.slice(0, NAMES_SHOWN).map((f) => f.path)}
          moreChanged={Math.max(0, usable.length - NAMES_SHOWN)}
          kept={kind.list.length - usable.length}
        />
      ),
    });
  };
  return (
    <>
      <PageHead title="Decisions" lead={vm.waiting.length > 0 ? DECIDE.waiting : DECIDE.none} />
      <div className="grid gap-x-8 lg:grid-cols-2">
        <div className="min-w-0">
          <Section title="Deletes to review">
            {vm.emptyDeletes === null ? (
              <ul
                aria-label="Deletes to review"
                data-panel=""
                className="rows overflow-hidden rounded-lg border border-border bg-card shadow-lift"
              >
                {waiting.map((g, i) => (
                  <Group
                    key={g.id}
                    group={g}
                    primary={i === 0 && !paused}
                    onOpen={() => setGroup(g.id)}
                  />
                ))}
              </ul>
            ) : (
              <Empty text={vm.emptyDeletes.text} />
            )}
          </Section>
          {vm.decided.length === 0 ? null : (
            <Section title="Decided">
              <Rows label="Decided">
                {vm.decided.map((g) => (
                  <Row
                    key={g.id}
                    icon={g.badge.icon}
                    title={g.title}
                    sub={g.line}
                    end={g.time === null ? null : <Time time={g.time} />}
                    open={() => setGroup(g.id)}
                  />
                ))}
              </Rows>
            </Section>
          )}
        </div>
        <div className="min-w-0 max-lg:pt-8">
          <Section title="Changes in the server folder">
            {vm.emptyFindings === null ? (
              <div className="grid gap-4">
                {kinds.map((kind) => {
                  const usable = kind.list.some((f) =>
                    f.buttons.some((b) => b.off === null && b.action.kind === "use-disk-version"),
                  );
                  const shown = kind.list.length > FEW + 1 ? kind.list.slice(0, FEW) : kind.list;
                  return (
                    <Panel key={kind.key}>
                      <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 p-4">
                        <Icon
                          name="hard-drive"
                          className={
                            TONE_TEXT[kind.first.badge.tone === "attention" ? "attention" : "quiet"]
                          }
                        />
                        <div>
                          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                            <h3 className="font-bold">
                              {kind.first.title}
                              {kind.list.length > 1 ? (
                                <span className="ms-2 font-normal text-muted-foreground tabular-nums">
                                  {count(kind.list.length)}
                                </span>
                              ) : null}
                            </h3>
                            {kind.first.state === "held" ? <Badge {...kind.first.badge} /> : null}
                          </div>
                          <p className="measure text-muted-foreground">{kind.first.line}</p>
                        </div>
                        {held.includes(kind) && kind.list.length > 1 && usable ? (
                          <div className="col-start-2 pt-2">
                            <Button onClick={() => askAll(kind)}>
                              Use {count(kind.list.length)} server folder versions
                            </Button>
                          </div>
                        ) : null}
                      </div>
                      <ul aria-label={kind.first.title} className="rows border-t border-border">
                        {shown.map((f) => (
                          <Row
                            key={f.id}
                            title={<Path path={f.path} />}
                            end={
                              app.waiting.has(f.id) ? "Deleted in a moment" : <Time time={f.time} />
                            }
                            open={() => setFinding(f)}
                          />
                        ))}
                        {shown.length === kind.list.length ? null : (
                          <Row
                            title={`Show all ${count(kind.list.length)}`}
                            open={() => setMany(kind.key)}
                          />
                        )}
                      </ul>
                    </Panel>
                  );
                })}
              </div>
            ) : (
              <Empty text={vm.emptyFindings.text} />
            )}
          </Section>
        </div>
      </div>
      <GroupSheet group={open} onClose={() => setGroup(null)} />
      <ManySheet
        kind={kinds.find((k) => k.key === many) ?? null}
        onClose={() => setMany(null)}
        onPick={(f) => {
          setMany(null);
          setFinding(f);
        }}
      />
      <FindingSheet finding={finding} onClose={() => setFinding(null)} />
    </>
  );
}
