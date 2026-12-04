/** What came in last, and what the server told. Answers (constitution X): Is it synced? */
import { relative } from "@obsidockd/ui";
import { alertsModel } from "@obsidockd/ui-admin";
import type { ReactNode } from "react";
import { useApp, useFacts } from "../app-state.js";
import { Panel, Path, Row, Rows, Section, Time } from "../components/parts.js";
import { Icon } from "../components/ui/icon.js";
import { ACTIVITY } from "../words.js";

const MOST = 6;

export function Activity(): ReactNode {
  const app = useApp();
  const { activity, server } = useFacts();
  const alerts = alertsModel(server).rows;
  return (
    <div className="min-w-0 max-lg:pt-8">
      <Section title="Activity">
        {activity === null || activity.length === 0 ? (
          <Panel className="p-4">
            <p className="measure text-muted-foreground">
              {activity === null ? ACTIVITY.notListed : ACTIVITY.none}
            </p>
          </Panel>
        ) : (
          <ul
            aria-label="Activity"
            data-panel=""
            className="rows rounded-md border border-border bg-card"
          >
            {activity.slice(0, MOST).map((a) => (
              <li key={a.id} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 px-4 py-2">
                <Icon name={ACTIVITY.kinds[a.kind].icon} className="text-muted-foreground" />
                <div className="min-w-0">
                  <p className="text-sm">
                    <span className="font-medium">{a.by}</span> {ACTIVITY.kinds[a.kind].words}
                  </p>
                  <p>
                    <Path path={a.path} />
                  </p>
                  <p className="text-sm text-muted-foreground">
                    <Time time={relative(a.at, server.clock)} />
                  </p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>
      {alerts.length === 0 ? null : (
        <Section title="Alerts">
          <Rows label="Alerts">
            <Row
              icon={alerts[0]?.icon ?? "info"}
              iconTone={alerts[0]?.tone ?? "info"}
              title={alerts[0]?.title}
              sub={<Time time={alerts[0]?.time ?? null} />}
              open={() => app.go("alerts")}
            />
            {alerts.length === 1 ? null : (
              <Row title={`All ${alerts.length} alerts`} open={() => app.go("alerts")} />
            )}
          </Rows>
        </Section>
      )}
    </div>
  );
}
