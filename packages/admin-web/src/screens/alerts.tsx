/** Answers (constitution X): What went wrong, and what do I do? */
import { count } from "@obsidockd/ui";
import { type AlertVm, alertsModel, bannerModel } from "@obsidockd/ui-admin";
import { type ReactNode, useMemo, useState } from "react";
import { useApp, useFacts } from "../app-state.js";
import { Details, Empty, PageHead, Panel, Row, StateWords, Time } from "../components/parts.js";
import { Button } from "../components/ui/button.js";
import { Sheet, SheetBody } from "../components/ui/overlay.js";
import { LongList } from "../components/virtual.js";
import { DONE, OLDER_SERVER, type PageName } from "../words.js";

const GO: Readonly<Record<string, readonly [PageName, string | null]>> = {
  "go-vaults": ["vaults", null],
  "go-devices": ["devices", null],
  "go-decisions": ["decisions", null],
  "go-recovery-steps": ["health", "recovery"],
  "go-banner": ["overview", null],
};

/** Three or more of one kind are one line with a number, and open to each of them. */
const GROUP_FROM = 3;

interface Line {
  readonly key: string;
  readonly first: AlertVm;
  readonly rows: readonly AlertVm[];
}

function linesOf(rows: readonly AlertVm[]): readonly Line[] {
  const kinds = new Map<string, AlertVm[]>();
  for (const row of rows) {
    const same = kinds.get(row.title);
    if (same === undefined) kinds.set(row.title, [row]);
    else same.push(row);
  }
  return [...kinds].flatMap(([title, same]) =>
    same.length < GROUP_FROM
      ? same.map((row) => ({ key: row.id, first: row, rows: [row] }))
      : [{ key: `group ${title}`, first: same[0] as AlertVm, rows: same }],
  );
}

export function Alerts(): ReactNode {
  const app = useApp();
  const { server } = useFacts();
  const vm = useMemo(() => alertsModel(server), [server]);
  const lines = useMemo(() => linesOf(vm.rows), [vm]);
  const [shown, setShown] = useState<string | null>(null);
  const open = lines.find((l) => l.key === shown) ?? null;
  const go = open?.first.buttons.find((b) => b.style !== "link") ?? null;
  const off = app.client.offers("dismiss-alert") ? null : OLDER_SERVER;
  const dismiss = (rows: readonly AlertVm[]): void => {
    setShown(null);
    const ids = rows.map((r) => r.id);
    void (async () => {
      const done = await app.client.act({ kind: "dismiss-alert", target: ids[0] ?? "" });
      if (done.kind !== "done") {
        await app.send([{ kind: "dismiss-alert", target: ids[0] ?? "" }], DONE.dismissed(1));
        return;
      }
      for (const target of ids.slice(1)) await app.client.act({ kind: "dismiss-alert", target });
      app.say(DONE.dismissed(ids.length), {
        ms: 10_000,
        undo: () =>
          void app.send(
            [...ids].reverse().map((target) => ({ kind: "bring-alert-back" as const, target })),
            "The alerts are back.",
          ),
      });
    })();
  };
  return (
    <>
      <PageHead
        title="Alerts"
        lead={
          vm.empty === null ? "What the server told you. What stands now is on the Overview." : null
        }
        action={
          vm.dismissAll === null ? null : (
            <Button off={off} onClick={() => dismiss(vm.rows)}>
              {vm.dismissAll.label}
            </Button>
          )
        }
      />
      {vm.empty === null ? (
        <Panel>
          <LongList
            label="Alerts"
            count={lines.length}
            estimate={68}
            keyOf={(i) => lines[i]?.key ?? String(i)}
            row={(i) => {
              const l = lines[i];
              if (l === undefined) return null;
              return (
                <Row
                  as="div"
                  icon={l.first.icon}
                  iconTone={l.first.tone}
                  title={
                    <>
                      {l.first.title}
                      {l.rows.length === 1 ? null : (
                        <span className="ms-2 font-normal text-muted-foreground tabular-nums">
                          {count(l.rows.length)}
                        </span>
                      )}
                    </>
                  }
                  sub={l.first.line}
                  end={<Time time={l.first.time} />}
                  open={() => setShown(l.key)}
                />
              );
            }}
          />
        </Panel>
      ) : (
        <Empty text={vm.empty.text} />
      )}
      <Sheet
        open={open !== null}
        onClose={() => setShown(null)}
        title={open?.first.title ?? ""}
        footer={
          open === null ? undefined : (
            <div className="grid gap-2">
              {go === null ? null : (
                <Button
                  variant={bannerModel(server) === null ? "primary" : "plain"}
                  onClick={() => {
                    const [page, id] = GO[go.action.kind] ?? ["overview", null];
                    setShown(null);
                    app.go(page, id);
                  }}
                >
                  {go.label}
                </Button>
              )}
              <Button off={off} onClick={() => dismiss(open.rows)}>
                {open.rows.length === 1 ? "Dismiss" : `Dismiss all ${count(open.rows.length)}`}
              </Button>
            </div>
          )
        }
      >
        {open === null ? null : (
          <>
            <SheetBody>
              <StateWords text={open.first} />
              <Details
                lines={open.first.details.rows.map(([name, value]) => `${name}: ${value}`)}
              />
            </SheetBody>
            {open.rows.length === 1 ? null : (
              <LongList
                label="When"
                height="max-h-[40dvh]"
                count={open.rows.length}
                estimate={44}
                keyOf={(i) => open.rows[i]?.id ?? String(i)}
                row={(i) => (
                  <p className="flex min-h-target items-center px-4 text-muted-foreground">
                    {open.rows[i]?.time.exact}
                  </p>
                )}
              />
            )}
          </>
        )}
      </Sheet>
    </>
  );
}
