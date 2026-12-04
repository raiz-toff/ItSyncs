/** Answers (constitution X): Is my data safe? What went wrong, and what do I do? */
import { count, relative } from "@obsidockd/ui";
import { healthModel } from "@obsidockd/ui-admin";
import { type ReactNode, useState } from "react";
import { useApp, useFacts } from "../app-state.js";
import { Details, PageHead, Panel, Row, Rows, Section, Time } from "../components/parts.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { BACKUP, DONE, RECOVERY } from "../words.js";

function Backup(): ReactNode {
  const app = useApp();
  const { server, backup, settings } = useFacts();
  const [busy, setBusy] = useState(false);
  if (!app.client.offers("backup-now")) {
    return (
      <Panel className="grid gap-4 p-4">
        <div className="measure grid gap-2">
          <p className="font-medium">{BACKUP.byHand}</p>
          <p className="text-muted-foreground">{BACKUP.byHandWhy}</p>
        </div>
        <ol className="measure grid list-decimal gap-2 ps-4">
          {BACKUP.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <Details lines={BACKUP.details(settings.backup ?? null)} />
        <p className="measure text-sm text-muted-foreground">{BACKUP.why}</p>
      </Panel>
    );
  }
  return (
    <Panel className="grid gap-4 p-4">
      <div className="measure">
        {backup === null || backup.lastAt === null ? (
          <>
            <p className="font-medium">{BACKUP.none}</p>
            <p className="text-muted-foreground">{BACKUP.noneTodo}</p>
          </>
        ) : (
          <>
            <p className="font-medium">
              The newest backup is from <Time time={relative(backup.lastAt, server.clock)} />.
            </p>
            <p className="text-muted-foreground">
              {backup.files === null ? null : `It has ${count(backup.files)} files. `}
              {backup.place === null ? null : `It is in ${backup.place}.`}
            </p>
          </>
        )}
        <p className="pt-2 text-sm text-muted-foreground">{BACKUP.why}</p>
      </div>
      <div>
        <Button
          busy={busy ? BACKUP.working : null}
          onClick={() => {
            setBusy(true);
            void app.send([{ kind: "backup-now" }], DONE.backup).finally(() => setBusy(false));
          }}
        >
          Make a backup now
        </Button>
      </div>
    </Panel>
  );
}

export function Health(): ReactNode {
  const app = useApp();
  const { server } = useFacts();
  const vm = healthModel(server);
  return (
    <>
      <PageHead title="Health and backup" />
      <div className="grid gap-x-8 lg:grid-cols-2">
        <div className="min-w-0">
          <Section title="Checks">
            <Rows label="Checks">
              {vm.rows.map((row) =>
                row.id === "disk-space" ? (
                  <Row
                    key={row.id}
                    title={row.name}
                    sub={row.text}
                    end={<Badge {...row.badge} />}
                    open={() => app.go("vaults")}
                    openLabel={`${row.name}: ${row.text} Show storage.`}
                  />
                ) : (
                  <Row
                    key={row.id}
                    title={row.name}
                    sub={row.text}
                    end={<Badge {...row.badge} />}
                  />
                ),
              )}
            </Rows>
          </Section>
        </div>
        <div className="min-w-0 max-lg:pt-8">
          <Section title="Backup">
            <Backup />
          </Section>
          <Section title="Recovery steps">
            <Panel className="p-4">
              <p className="measure pb-2 text-muted-foreground">
                For a server that can&apos;t read its history, or a lost disk. In this order:
              </p>
              <ol className="measure grid list-decimal gap-2 ps-4">
                {RECOVERY.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
            </Panel>
          </Section>
        </div>
      </div>
    </>
  );
}
