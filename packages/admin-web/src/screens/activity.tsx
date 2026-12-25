/** Recent sync activity stream and active server alerts rail. */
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
    <div className="min-w-0 max-lg:pt-6">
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
            className="rows overflow-hidden rounded-lg border border-border bg-card shadow-lift"
          >
            {activity.slice(0, MOST).map((a) => (
              <li key={a.id} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 px-4 py-3">
                <span className="flex size-[28px] items-center justify-center rounded-sm border border-border bg-muted">
                  <Icon
                    name={ACTIVITY.kinds[a.kind].icon}
                    size="small"
                    className="text-muted-foreground"
                  />
                </span>
                <div className="min-w-0">
                  <p className="text-sm">
                    <span className="font-semibold">{a.by}</span>{" "}
                    <span className="text-muted-foreground">{ACTIVITY.kinds[a.kind].words}</span>
                  </p>
                  <p>
                    <Path path={a.path} />
                  </p>
                  <p className="text-xs text-subtle">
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
