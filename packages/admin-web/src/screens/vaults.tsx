/** Answers (constitution X): Is my data safe? Can I undo this? */
import { exactTime, relative } from "@obsidockd/ui";
import { type VaultVm, vaultStorageModel, vaultsModel } from "@obsidockd/ui-admin";
import { type ReactNode, useState } from "react";
import { useApp, useFacts } from "../app-state.js";
import {
  Details,
  Empty,
  KeyValues,
  NotFound,
  PageHead,
  Path,
  Row,
  Rows,
  Section,
  StateWords,
  Time,
} from "../components/parts.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Progress } from "../components/ui/feedback.js";
import { Field } from "../components/ui/field.js";
import { Sheet, SheetBody } from "../components/ui/overlay.js";
import { hrefOf } from "../lib/route.js";
import { DONE, EXPORT, NEW_VAULT, NOT_HERE, STORAGE, VAULT_RESTORE } from "../words.js";
import { StorageRows, StorageSection, useStorage } from "./storage.js";

/** How a vault is added: on the server, since the admin page cannot do it. */
export function AddVault({
  open,
  onClose,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
}): ReactNode {
  return (
    <Sheet open={open} onClose={onClose} title={NEW_VAULT.title} side="centre">
      <div className="grid gap-4 p-4">
        <p className="measure">{NEW_VAULT.byHand}</p>
        <p className="measure text-muted-foreground">{NEW_VAULT.lead}</p>
        <ol className="measure grid list-decimal gap-2 ps-4">
          {NEW_VAULT.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <Details lines={NEW_VAULT.details} />
        <Button onClick={onClose}>Close</Button>
      </div>
    </Sheet>
  );
}
function RestoreVault({
  vault,
  onClose,
}: {
  readonly vault: VaultVm | null;
  readonly onClose: () => void;
}): ReactNode {
  const app = useApp();
  const { server } = useFacts();
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <Sheet open={vault !== null} onClose={onClose} title="Restore to an earlier time" side="centre">
      <form
        className="grid gap-4 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (vault === null) return;
          const form = new FormData(e.currentTarget);
          const to = Date.parse(`${form.get("day")}T${form.get("time")}Z`);
          const at = to - server.clock.offsetMinutes * 60_000;
          if (Number.isNaN(at)) return setProblem("Choose a day and a time.");
          if (at > server.clock.nowMs) return setProblem("Choose a time that has passed.");
          setProblem(null);
          onClose();
          app.ask({
            title: VAULT_RESTORE.title(vault.name, exactTime(at, server.clock)),
            body: [
              "Every file returns to its content and place at that time. Files created later stay.",
              "Nothing is deleted. You can undo this.",
            ],
            safe: "Cancel",
            act: "Restore the vault",
            destructive: false,
            run: () =>
              void app.send(
                [{ kind: "restore-vault", target: vault.id, to: at }],
                DONE.vaultRestore,
              ),
          });
        }}
      >
        <p className="measure text-muted-foreground">{VAULT_RESTORE.lead}</p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Day" name="day" type="date" required problem={problem} />
          <Field label="Time" name="time" type="time" required defaultValue="09:30" />
        </div>
        <Button type="submit" variant="primary">
          Continue
        </Button>
      </form>
    </Sheet>
  );
}

function UndoPoints(): ReactNode {
  const app = useApp();
  const { undoPoints, server } = useFacts();
  if (undoPoints === null || undoPoints.length === 0) return null;
  return (
    <Section title="Undo points">
      <div className="grid gap-4">
        {undoPoints.map((u) => (
          <div
            key={u.id}
            data-panel=""
            className="grid gap-4 rounded-md border border-border bg-card p-4"
          >
            <div className="measure">
              <h3 className="font-bold">
                Restore of &quot;{u.vaultName}&quot; to {exactTime(u.restoredTo, server.clock)}
              </h3>
              <p className="text-sm text-muted-foreground">
                Made <Time time={relative(u.madeAt, server.clock)} />. {VAULT_RESTORE.point}
              </p>
            </div>
            {u.running === null ? (
              <div className="flex flex-wrap items-center gap-8">
                <Button
                  onClick={() =>
                    app.ask({
                      title: VAULT_RESTORE.undoTitle,
                      body: VAULT_RESTORE.undoBody,
                      safe: "Cancel",
                      act: "Undo the restore",
                      destructive: false,
                      run: () =>
                        void app.send(
                          [{ kind: "undo-vault-restore", target: u.id }],
                          DONE.undoRestore,
                        ),
                    })
                  }
                >
                  Undo the restore
                </Button>
                <Button
                  variant="quiet"
                  onClick={() =>
                    app.ask({
                      title: VAULT_RESTORE.removeTitle,
                      body: VAULT_RESTORE.removeBody,
                      safe: "Keep it",
                      act: "Remove undo point",
                      destructive: true,
                      run: () =>
                        void app.send(
                          [{ kind: "delete-undo-point", target: u.id }],
                          DONE.undoPoint,
                        ),
                    })
                  }
                >
                  Remove undo point
                </Button>
              </div>
            ) : (
              <Progress
                words={
                  u.running.total === 0
                    ? "The restore is running. If the server restarts, the restore continues."
                    : `Restoring ${u.running.done} of ${u.running.total} files. If the server restarts, the restore continues.`
                }
                percent={u.running.total === 0 ? null : (u.running.done / u.running.total) * 100}
              />
            )}
            {u.left.length === 0 ? null : (
              <div>
                <h4 className="text-sm font-bold">Left as they are</h4>
                <ul className="rows">
                  {u.left.map((l) => (
                    <li key={l.path} className="py-2">
                      <Path path={l.path} />
                      <span className="measure block text-sm text-muted-foreground">{l.why}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ))}
      </div>
    </Section>
  );
}

/** Export of one vault: a button where the server does it, else where the files are. */
function ExportVault({ vault }: { readonly vault: VaultVm }): ReactNode {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  if (!app.client.offers("export-vault")) {
    return (
      <div className="grid gap-2">
        <p className="measure text-sm text-muted-foreground">{EXPORT.byHand}</p>
        <p className="measure text-sm text-muted-foreground">{EXPORT.note}</p>
        <Details lines={EXPORT.details(vault.id)} />
      </div>
    );
  }
  return (
    <Button
      busy={busy ? EXPORT.working : null}
      onClick={() => {
        setBusy(true);
        void app
          .send([{ kind: "export-vault", target: vault.id }], DONE.export)
          .finally(() => setBusy(false));
      }}
    >
      {EXPORT.act}
    </Button>
  );
}

export function Vaults(): ReactNode {
  const app = useApp();
  const facts = useFacts();
  const [adding, setAdding] = useState(false);
  const [restoring, setRestoring] = useState<VaultVm | null>(null);
  const [storage, retryStorage] = useStorage();
  const vm = vaultsModel(facts.server);
  const wanted = app.route.id;
  const shown = vm.vaults.find((v) => v.id === wanted) ?? null;
  const kept = storage?.kind === "ok" ? storage.value.vaults.find((v) => v.vault === wanted) : null;
  return (
    <>
      <PageHead
        title="Vaults"
        lead={vm.note}
        action={<Button onClick={() => setAdding(true)}>{NEW_VAULT.how}</Button>}
      />
      {wanted !== null && shown === null ? (
        <div className="pb-4">
          <NotFound what={NOT_HERE.vault} back="All vaults" href={hrefOf("vaults")} />
        </div>
      ) : null}
      {vm.empty === null ? (
        <Rows label="Vaults">
          {vm.vaults.map((v) => (
            <Row
              key={v.id}
              icon="folder"
              title={v.name}
              sub={v.badge.tone === "good" ? v.summary : v.line}
              end={<Badge {...v.badge} />}
              open={() => app.go("vaults", v.id)}
            />
          ))}
        </Rows>
      ) : (
        <Empty
          text={NEW_VAULT.none}
          action={<Button onClick={() => setAdding(true)}>{NEW_VAULT.how}</Button>}
        />
      )}
      {app.client.offers("storage") || facts.disk !== null ? (
        <StorageSection answer={storage} retry={retryStorage} />
      ) : null}
      <UndoPoints />
      <Sheet
        open={shown !== null}
        onClose={() => app.go("vaults")}
        title={shown?.name ?? ""}
        footer={
          shown === null ? undefined : (
            <div className="grid gap-2">
              <Button
                onClick={() => {
                  app.go("vaults");
                  setRestoring(shown);
                }}
              >
                Restore to an earlier time
              </Button>
              {app.client.offers("deleted-files") ? (
                <Button asChild>
                  <a href={hrefOf("deleted", shown.id)}>Show deleted files</a>
                </Button>
              ) : null}
            </div>
          )
        }
      >
        {shown === null ? null : (
          <SheetBody>
            <div>
              <Badge {...shown.badge} />
            </div>
            <StateWords text={shown} />
            {kept === null || kept === undefined ? null : (
              <StorageRows rows={vaultStorageModel(kept).rows} />
            )}
            <KeyValues
              rows={shown.rows.map(
                ([k, v]) =>
                  [
                    k,
                    k === "History kept" && facts.settings.keepsEveryVersion
                      ? STORAGE.everyVersion
                      : v,
                  ] as const,
              )}
            />
            <ExportVault vault={shown} />
          </SheetBody>
        )}
      </Sheet>
      <AddVault open={adding} onClose={() => setAdding(false)} />
      <RestoreVault vault={restoring} onClose={() => setRestoring(null)} />
    </>
  );
}
