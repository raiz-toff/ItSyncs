/** Devices inventory: sortable, filterable, virtualized data table with slide-over inspector. */
import { count } from "@obsidockd/ui";
import {
  bannerModel,
  type DeviceRowVm,
  devicesModel,
  removeDeviceModel,
} from "@obsidockd/ui-admin";
import {
  createColumnHelper,
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  type SortingState,
  useReactTable,
} from "@tanstack/react-table";
import { useWindowVirtualizer } from "@tanstack/react-virtual";
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";
import { questionOf, useApp, useFacts } from "../app-state.js";
import {
  Details,
  Empty,
  KeyValues,
  NotFound,
  PageHead,
  StateWords,
  Time,
} from "../components/parts.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Field, SearchField } from "../components/ui/field.js";
import { Icon } from "../components/ui/icon.js";
import { RowMenu } from "../components/ui/menu.js";
import { Sheet, SheetBody } from "../components/ui/overlay.js";
import { WINDOW_FROM } from "../components/virtual.js";
import { cn } from "../lib/cn.js";
import { hrefOf } from "../lib/route.js";
import { olderThan } from "../lib/versions.js";
import { DEVICE_STATE_NOT_TOLD, DONE, NOT_HERE, NOT_KNOWN, UNDO, UPDATES } from "../words.js";
import { AddDevice } from "./add-device.js";

const helper = createColumnHelper<DeviceRowVm>();
const attention = (row: DeviceRowVm): number => (row.badge.tone === "attention" ? 0 : 1);
const COLUMNS = [
  helper.accessor("name", { header: "Device", sortingFn: "alphanumeric" }),
  helper.accessor((r) => `${attention(r)} ${r.badge.word}`, { id: "status", header: "Status" }),
  helper.accessor((r) => r.lastSeen?.iso ?? "", { id: "seen", header: "Last seen" }),
];

const GRID =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 sm:grid-cols-[minmax(0,5fr)_minmax(0,6fr)_minmax(0,3fr)_44px]";
const SORT_WORDS = { asc: "ascending", desc: "descending" } as const;

function DeviceDetails({
  row,
  known,
  server,
}: {
  readonly row: DeviceRowVm;
  readonly known: boolean;
  readonly server: string | null;
}): ReactNode {
  return (
    <SheetBody>
      <div>
        <Badge {...row.badge} />
      </div>
      <StateWords text={row} />
      {row.notes.map((note) => (
        <p key={note} className="measure text-muted-foreground">
          {note}
        </p>
      ))}
      {server === null ? null : (
        <p className="measure text-muted-foreground">{UPDATES.olderPluginHelp(server)}</p>
      )}
      <KeyValues
        rows={[
          ["Vault", row.vault],
          ["Device type", row.platform],
          [
            "Plugin version",
            server === null ? row.version : `${row.version}, ${UPDATES.olderPlugin(server)}`,
          ],
          ["Connected", <Time key="c" time={row.connected} />],
          ["Last seen", known ? <Time key="t" time={row.lastSeen} /> : NOT_KNOWN],
          ["Changes it has not received", row.behind],
          ["Changes it has not sent", row.waiting],
          ["Needs attention on it", row.attention],
          ...row.counts,
        ]}
      />
      <Details lines={row.support.map(([name, value]) => `${name}: ${value}`)} />
    </SheetBody>
  );
}

export function RenameDevice({
  device,
  onClose,
}: {
  readonly device: { readonly id: string; readonly name: string } | null;
  readonly onClose: () => void;
}): ReactNode {
  const app = useApp();
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <Sheet
      open={device !== null}
      onClose={onClose}
      title={`Rename ${device?.name ?? ""}`}
      side="centre"
    >
      <form
        className="grid gap-4 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          const name = String(new FormData(e.currentTarget).get("name") ?? "").trim();
          if (device === null) return;
          if (name === "") return setProblem("Type a name for this device.");
          setProblem(null);
          onClose();
          void app.send([{ kind: "rename-device", target: device.id, name }], DONE.renamed(name));
        }}
      >
        <Field
          label="Name of the device"
          name="name"
          defaultValue={device?.name ?? ""}
          maxLength={100}
          required
          problem={problem}
          autoComplete="off"
          help="Only this page and the history show this name."
        />
        <Button type="submit" variant="primary">
          Rename
        </Button>
      </form>
    </Sheet>
  );
}

export function Devices(): ReactNode {
  const app = useApp();
  const facts = useFacts();
  const { version } = facts.settings;
  const { server } = facts;
  const [adding, setAdding] = useState(false);
  const [again, setAgain] = useState<{ id: string; name: string; vaultId: string } | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const shown = app.route.id;
  const setShown = (id: string | null): void => app.go("devices", id);
  const [find, setFind] = useState("");
  const [sorting, setSorting] = useState<SortingState>([]);
  const vm = useMemo(() => devicesModel(server), [server]);
  const rows = useMemo(
    () =>
      facts.deviceStateKnown
        ? vm.rows
        : vm.rows.map((r) => ({
            ...r,
            badge: {
              tone: "quiet" as const,
              icon: "info" as const,
              word: DEVICE_STATE_NOT_TOLD.badge,
            },
            kind: "not-known" as const,
            line: DEVICE_STATE_NOT_TOLD.line,
            what: DEVICE_STATE_NOT_TOLD.line,
            safe: "Nothing was changed.",
            todo: "Open Obsidian on that device to see its sync status.",
          })),
    [vm, facts.deviceStateKnown],
  );
  const table = useReactTable({
    data: rows as DeviceRowVm[],
    columns: COLUMNS,
    state: { sorting, globalFilter: find },
    onSortingChange: setSorting,
    onGlobalFilterChange: setFind,
    globalFilterFn: (row, _column, text: string) =>
      `${row.original.name} ${row.original.vault} ${row.original.badge.word}`
        .toLowerCase()
        .includes(text.toLowerCase()),
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getRowId: (r) => `${r.id} ${r.vault}`,
  });
  const list = table.getRowModel().rows;
  const details = rows.find((r) => r.id === shown) ?? null;
  const paused = bannerModel(server) !== null;

  const remove = (row: DeviceRowVm): void => {
    const device = server.devices.find((d) => d.state.device === row.id);
    if (device === undefined) return;
    app.ask(
      questionOf(removeDeviceModel(device), () =>
        app.sendLater(
          UNDO.removing(row.name),
          [row.id],
          [{ kind: "remove-device", target: row.id }],
          DONE.removed(row.name),
        ),
      ),
    );
  };

  const line = (row: DeviceRowVm): ReactNode => {
    const leaving = app.waiting.has(row.id);
    return (
      <>
        <td className="flex min-w-0 items-center gap-3">
          <span className="flex size-[32px] flex-none items-center justify-center rounded-sm border border-border bg-muted">
            <Icon name={row.icon} size="small" className="text-muted-foreground" />
          </span>
          <span className="min-w-0">
            <button
              type="button"
              onClick={() => setShown(row.id)}
              className="text-start font-semibold after:absolute after:inset-0 after:content-[''] hover:underline"
            >
              {row.name}
            </button>
            <span className="block text-sm text-muted-foreground">
              {row.vault}, {row.platform}, plugin {row.version}
              {olderThan(row.version, version) ? `, ${UPDATES.olderPlugin(version ?? "")}` : null}
            </span>
          </span>
        </td>
        <td className="grid min-w-0 justify-items-start gap-1 max-sm:col-start-1 max-sm:ps-8">
          {leaving ? (
            <Badge tone="quiet" icon="unlink" word="Removed in a moment" />
          ) : (
            <Badge {...row.badge} />
          )}
          {row.kind === "up-to-date" && row.needsThere === null ? null : (
            <span className="measure text-sm text-muted-foreground">
              {row.needsThere ?? row.line}
            </span>
          )}
        </td>
        <td className="text-sm text-muted-foreground max-sm:col-start-1 max-sm:ps-8">
          {facts.deviceStateKnown ? <Time time={row.lastSeen} /> : NOT_KNOWN}
        </td>
        <td className="relative z-10 flex justify-end max-sm:col-start-2 max-sm:row-start-1">
          <RowMenu
            label={`Actions for ${row.name}`}
            items={[
              { label: "Rename", run: () => setRenaming({ id: row.id, name: row.name }) },
              {
                label: "Connect again",
                run: () =>
                  setAgain({
                    id: row.id,
                    name: row.name,
                    vaultId:
                      server.devices.find((d) => d.state.device === row.id)?.state.vault ?? "",
                  }),
              },
              { label: "Remove device", run: () => remove(row), removes: true },
            ].filter((i) => i.label !== "Rename" || app.client.offers("rename-device"))}
          />
        </td>
      </>
    );
  };

  return (
    <>
      <PageHead
        title="Devices"
        action={
          app.client.offers("pair") && vm.empty === null ? (
            <Button variant={paused ? "plain" : "primary"} onClick={() => setAdding(true)}>
              {vm.add.label}
            </Button>
          ) : null
        }
      />
      {shown !== null && details === null ? (
        <div className="pb-4">
          <NotFound what={NOT_HERE.device} back="All devices" href={hrefOf("devices")} />
        </div>
      ) : null}
      {vm.empty !== null ? (
        <Empty
          text={vm.empty.text}
          action={
            app.client.offers("pair") ? (
              <Button variant={paused ? "plain" : "primary"} onClick={() => setAdding(true)}>
                {vm.add.label}
              </Button>
            ) : null
          }
        />
      ) : null}
      {rows.length > 8 ? (
        <div className="grid gap-1 pb-4">
          <SearchField label="Find a device" value={find} onValue={setFind} />
          <p role="status" className="text-sm text-muted-foreground tabular-nums">
            {list.length === rows.length
              ? `${count(rows.length)} devices`
              : `${count(list.length)} of ${count(rows.length)} devices`}
          </p>
        </div>
      ) : null}
      {rows.length === 0 ? null : (
        <table
          aria-label="The devices and where each one stands"
          aria-rowcount={list.length + 1}
          data-panel=""
          className="block overflow-hidden rounded-lg border border-border bg-card shadow-lift"
        >
          <thead className="block bg-muted">
            <tr className={cn(GRID, "border-b border-border px-4 max-sm:sr-only")}>
              {table.getFlatHeaders().map((h) => {
                const sorted = h.column.getIsSorted();
                return (
                  <th
                    scope="col"
                    key={h.id}
                    aria-sort={sorted === false ? "none" : SORT_WORDS[sorted]}
                  >
                    <button
                      type="button"
                      onClick={h.column.getToggleSortingHandler()}
                      className="flex min-h-target min-w-target items-center gap-1 text-xs font-semibold text-muted-foreground hover:text-foreground"
                    >
                      {String(h.column.columnDef.header)}
                      <Icon
                        name={sorted === "desc" ? "arrow-down" : "arrow-up"}
                        size="tiny"
                        className={cn(sorted === false ? "opacity-0" : "")}
                      />
                    </button>
                  </th>
                );
              })}
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          {list.length === 0 ? (
            <tbody>
              <tr>
                <td className="px-4 py-8 text-muted-foreground">
                  No device matches &quot;{find}&quot;. Try a part of its name.
                </td>
              </tr>
            </tbody>
          ) : (
            <Lines list={list.map((r) => ({ key: r.id, row: r.original }))} line={line} />
          )}
        </table>
      )}
      <Sheet
        open={details !== null}
        onClose={() => setShown(null)}
        title={details?.name ?? ""}
        footer={
          details === null ? undefined : (
            <Button
              className="w-full"
              onClick={() => {
                setShown(null);
                setAgain({
                  id: details.id,
                  name: details.name,
                  vaultId:
                    server.devices.find((d) => d.state.device === details.id)?.state.vault ?? "",
                });
              }}
            >
              Connect again
            </Button>
          )
        }
      >
        {details === null ? null : (
          <DeviceDetails
            row={details}
            known={facts.deviceStateKnown}
            server={olderThan(details.version, version) ? version : null}
          />
        )}
      </Sheet>
      <RenameDevice device={renaming} onClose={() => setRenaming(null)} />
      <AddDevice
        open={adding || again !== null}
        again={again}
        onClose={() => {
          setAdding(false);
          setAgain(null);
        }}
      />
    </>
  );
}

function Lines({
  list,
  line,
}: {
  readonly list: readonly { readonly key: string; readonly row: DeviceRowVm }[];
  readonly line: (row: DeviceRowVm) => ReactNode;
}): ReactNode {
  const box = useRef<HTMLTableSectionElement>(null);
  const [offset, setOffset] = useState(0);
  const long = list.length > WINDOW_FROM;
  useLayoutEffect(() => {
    setOffset((box.current?.getBoundingClientRect().top ?? 0) + window.scrollY);
  }, []);
  const v = useWindowVirtualizer({
    count: long ? list.length : 0,
    estimateSize: () => 72,
    overscan: 8,
    scrollMargin: offset,
    getItemKey: (i) => list[i]?.key ?? i,
    initialRect: { width: 0, height: 900 },
  });
  const look = cn(GRID, "relative px-4 py-row hover:bg-hover");
  if (!long) {
    return (
      <tbody className="rows block">
        {list.map(({ key, row }) => (
          <tr key={key} data-row="" tabIndex={-1} className={look}>
            {line(row)}
          </tr>
        ))}
      </tbody>
    );
  }
  return (
    <tbody
      ref={box}
      className="relative block"
      style={{ height: v.getTotalSize() }}
      data-windowed={list.length}
    >
      {v.getVirtualItems().map((item) => (
        <tr
          key={item.key}
          ref={v.measureElement}
          data-index={item.index}
          aria-rowindex={item.index + 2}
          data-row=""
          tabIndex={-1}
          className={cn(look, "absolute inset-x-0 top-0 border-b border-border")}
          style={{ position: "absolute", transform: `translateY(${item.start - offset}px)` }}
        >
          {list[item.index] === undefined
            ? null
            : line((list[item.index] as { row: DeviceRowVm }).row)}
        </tr>
      ))}
    </tbody>
  );
}
