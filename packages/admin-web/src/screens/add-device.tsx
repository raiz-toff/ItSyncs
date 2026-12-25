/** Answers (constitution X): What do I do? What went wrong? */
import { groupCode } from "@obsidockd/ui";
import { type AddDeviceStep, addDeviceModel } from "@obsidockd/ui-admin";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { encode } from "uqr";
import { copyText, useApp } from "../app-state.js";
import { Button } from "../components/ui/button.js";
import { RadioGroup } from "../components/ui/choice.js";
import { Progress } from "../components/ui/feedback.js";
import { Icon } from "../components/ui/icon.js";
import { Sheet, SheetBody } from "../components/ui/overlay.js";
import type { NewPairing, PairState } from "../data/client.js";
import { LOADING, PAIR } from "../words.js";

/** `label` says what the code is for, where it is not for connecting a device. */
export function Qr({
  link,
  label = "QR code with the link to connect a device. The code below does the same.",
}: {
  readonly link: string;
  readonly label?: string;
}): ReactNode {
  const { data, size } = encode(link, { ecc: "M", border: 4 });
  const squares = data
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : "")))
    .join("");
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={label}
      className="qr w-full max-w-[240px] rounded-sm"
      shapeRendering="crispEdges"
    >
      <path d={squares} />
    </svg>
  );
}

/** Extracts the `server` URL parameter from an `obsidian://itsyncs?...` pairing link, if present. */
function linkServerAddress(link: string | null): string | null {
  if (link === null || !URL.canParse(link)) return null;
  const server = new URL(link).searchParams.get("server");
  return server !== null && server.trim() !== "" ? server.trim() : null;
}

export function AddDevice({
  open,
  onClose,
  again = null,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  /** The device that is connected again. */
  readonly again?: {
    readonly id: string;
    readonly name: string;
    readonly vaultId: string;
  } | null;
}): ReactNode {
  const app = useApp();
  const { client } = app;
  const server = app.snapshot.facts?.server;
  const vaults = server?.vaults ?? [];
  const [vault, setVault] = useState<string | null>(null);
  const [pairing, setPairing] = useState<NewPairing | null>(null);
  const [state, setState] = useState<PairState | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** How many checks in a row got no answer. From the second on, the screen says so. */
  const [missed, setMissed] = useState(0);
  const [checking, setChecking] = useState(false);
  const asked = useRef(0);

  useEffect(() => {
    if (open) return;
    asked.current += 1;
    setPairing(null);
    setState(null);
    setProblem(null);
    setBusy(false);
    setMissed(0);
  }, [open]);

  const check = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    if (pairing === null) return;
    let mine = true;
    const ask = async (): Promise<void> => {
      const answer = await client.pairState(pairing.id);
      if (!mine) return;
      if (answer.kind === "ok") {
        setState(answer.value);
        setMissed(0);
      } else setMissed((n) => n + 1);
    };
    check.current = ask;
    void ask();
    const timer = setInterval(() => void ask(), 2000);
    return () => {
      mine = false;
      clearInterval(timer);
    };
  }, [client, pairing]);
  /** Two checks without an answer: the screen stops turning and says so. */
  const lost = missed >= 2 && state?.kind !== "connected" && state?.kind !== "expired";

  // The device is on the server now, so the list behind this dialog shows it at once.
  const connected = state?.kind === "connected";
  useEffect(() => {
    if (connected) void client.refresh();
  }, [client, connected]);

  const chosen = again?.vaultId ?? vault ?? vaults[0]?.id ?? null;
  const make = async (): Promise<void> => {
    if (chosen === null) return;
    const mine = ++asked.current;
    setBusy(true);
    setProblem(null);
    setState(null);
    setMissed(0);
    const answer = await client.pair(chosen, again?.id);
    if (mine !== asked.current) return;
    setBusy(false);
    if (answer.kind === "made") setPairing(answer.pairing);
    else if (answer.kind === "no-answer") setProblem(PAIR.noAnswer);
    else setProblem(answer.reason === "too-many-open-codes" ? PAIR.tooMany : PAIR.notMade);
  };

  const step: AddDeviceStep =
    vaults.length === 0
      ? "no-vault"
      : state?.kind === "connected"
        ? "connected"
        : state?.kind === "expired"
          ? "expired"
          : pairing === null
            ? "start"
            : "code";
  const vm = addDeviceModel({
    appName: server?.appName ?? "ItSyncs",
    step,
    vaults: vaults.map(({ id, name }) => ({ id, name })),
    chosenVault: chosen,
    code: pairing?.shortCode ?? null,
    link: pairing?.link ?? null,
    qr: null,
    worksForMinutes: pairing?.worksForMinutes ?? null,
    deviceName: state?.kind === "connected" ? state.deviceName : null,
    progress: state?.kind === "connected" ? state.progress : null,
  });
  const main = {
    "no-vault": (
      <Button
        variant="primary"
        className="w-full"
        onClick={() => {
          onClose();
          app.go("vaults");
        }}
      >
        Show vaults
      </Button>
    ),
    start: (
      <Button
        variant="primary"
        className="w-full"
        onClick={() => void make()}
        busy={busy ? LOADING.code : null}
      >
        Show code
      </Button>
    ),
    code: (
      <Button className="w-full" onClick={() => void make()} busy={busy ? LOADING.code : null}>
        Make a new code
      </Button>
    ),
    expired: (
      <Button
        variant="primary"
        className="w-full"
        onClick={() => void make()}
        busy={busy ? LOADING.code : null}
      >
        Make a new code
      </Button>
    ),
    connected: (
      <Button variant="primary" className="w-full" onClick={onClose}>
        Done
      </Button>
    ),
  }[step];
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={again === null ? vm.title : `Connect ${again.name} again`}
      footer={main}
    >
      <SheetBody>
        {again === null || step !== "start" ? null : (
          <p className="measure">{PAIR.again(again.name)}</p>
        )}
        {vm.lead.map((line) => (
          <p key={line} className="measure text-muted-foreground">
            {line}
          </p>
        ))}
        {problem === null ? null : (
          <p role="alert" className="measure flex gap-2 text-stopped">
            <Icon name="triangle-alert" />
            <span>{problem}</span>
          </p>
        )}
        {again !== null || vm.vaults.length === 0 ? null : (
          <RadioGroup.Root
            aria-label="Vault"
            value={chosen ?? ""}
            onValueChange={setVault}
            className="rows rounded-md border border-border"
          >
            {vm.vaults.map((v) => (
              <RadioGroup.Item
                key={v.id}
                value={v.id}
                className="group flex min-h-target w-full items-center gap-3 px-3 text-start"
              >
                <span className="flex size-icon items-center justify-center rounded-full border border-input group-data-[state=checked]:border-primary">
                  <RadioGroup.Indicator className="block size-[12px] rounded-full bg-primary" />
                </span>
                {v.name}
              </RadioGroup.Item>
            ))}
          </RadioGroup.Root>
        )}
        {vm.code === null
          ? null
          : (() => {
              const shownCode = groupCode(vm.code);
              const serverAddress =
                linkServerAddress(pairing?.link ?? null) ??
                app.snapshot.facts?.settings.address ??
                (typeof window !== "undefined" ? window.location.origin : null);
              return (
                <div className="grid gap-4 rounded-md border border-border bg-card p-4">
                  {pairing?.link === null || pairing?.link === undefined ? null : (
                    <div className="grid justify-items-center">
                      <Qr link={pairing.link} />
                    </div>
                  )}
                  {serverAddress === null ? null : (
                    <div className="grid gap-2 border-t border-border pt-3">
                      <p className="text-xs font-semibold text-muted-foreground">{PAIR.address}</p>
                      <p className="break-all font-mono text-sm" translate="no">
                        {serverAddress}
                      </p>
                      <div>
                        <Button
                          onClick={() => void copyText(app, serverAddress, PAIR.addressCopied)}
                        >
                          {PAIR.copyAddress}
                        </Button>
                      </div>
                    </div>
                  )}
                  <div className="grid gap-2 border-t border-border pt-3">
                    <p className="text-xs font-semibold text-muted-foreground">{PAIR.code}</p>
                    <p className="font-mono text-2xl font-bold tracking-wide" translate="no">
                      <span className="sr-only">Code: </span>
                      {shownCode}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button onClick={() => void copyText(app, shownCode, PAIR.codeCopied)}>
                        {PAIR.copyCode}
                      </Button>
                      {vm.link === null || step !== "code" ? null : (
                        <Button onClick={() => void copyText(app, vm.link ?? "")}>Copy link</Button>
                      )}
                    </div>
                  </div>
                  {lost ? (
                    <div
                      role="alert"
                      className="grid justify-items-center gap-2 border-t border-border pt-3"
                    >
                      <p className="measure flex gap-2 text-attention">
                        <Icon name="triangle-alert" />
                        <span>{PAIR.lost}</span>
                      </p>
                      <Button
                        busy={checking ? LOADING.more : null}
                        onClick={() => {
                          setChecking(true);
                          void check.current().finally(() => setChecking(false));
                        }}
                      >
                        {PAIR.tryAgain}
                      </Button>
                    </div>
                  ) : (
                    <p
                      role="status"
                      className="flex items-center gap-2 border-t border-border pt-3 text-muted-foreground"
                    >
                      <Icon name="refresh-cw" className="animate-turn" />
                      {vm.waiting}
                    </p>
                  )}
                </div>
              );
            })()}
        {step === "code" && state === null ? (
          <p className="measure text-sm text-muted-foreground">{PAIR.watch}</p>
        ) : null}
        {vm.progress === null ? null : <Progress {...vm.progress} />}
      </SheetBody>
    </Sheet>
  );
}
