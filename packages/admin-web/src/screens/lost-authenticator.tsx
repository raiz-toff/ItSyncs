/** Post-recovery-code sign-in gate when an authenticator app is still active. */
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useApp, useFacts } from "../app-state.js";
import { AuthenticatorOff, AuthenticatorSetup } from "../components/authenticator.js";
import { Logo } from "../components/logo.js";
import { Panel } from "../components/parts.js";
import { Button } from "../components/ui/button.js";
import { AUTHENTICATOR, CODES } from "../words.js";

type Doing = "choose" | "set-up" | "off";

const TITLE: Readonly<Record<Doing, string>> = {
  choose: AUTHENTICATOR.lost.title,
  "set-up": AUTHENTICATOR.setup.titleReplace,
  off: AUTHENTICATOR.off.title,
};

export function LostAuthenticator(): ReactNode {
  const app = useApp();
  const { account } = useFacts();
  const [doing, setDoing] = useState<Doing>("choose");
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    document.title = `${TITLE[doing]}, ItSyncs`;
    title.current?.focus();
  }, [doing]);
  const back = { words: AUTHENTICATOR.lost.back, run: () => setDoing("choose") };
  return (
    <main id="main" className="mx-auto grid max-w-[560px] gap-4 px-4 py-8">
      <p className="flex items-center gap-2 text-md font-semibold tracking-tight">
        <Logo className="size-[28px]" joining />
        <span>ItSyncs</span>
      </p>
      <Panel className="grid gap-4 p-4 sm:p-6">
        <h1 ref={title} tabIndex={-1} className="text-xl font-semibold tracking-tight outline-none">
          {TITLE[doing]}
        </h1>
        {doing === "set-up" ? (
          <AuthenticatorSetup cancel={back} onDone={() => app.client.settleLostAuthenticator()} />
        ) : doing === "off" ? (
          <AuthenticatorOff
            cancel={back}
            onDone={() => {
              app.say(AUTHENTICATOR.off.done);
              app.client.settleLostAuthenticator();
            }}
          />
        ) : (
          <>
            <p className="measure text-muted-foreground">
              {AUTHENTICATOR.lost.used}{" "}
              {account === null ? null : CODES.left(account.codesLeft, account.codesTotal)}
            </p>
            <p className="measure text-muted-foreground">{AUTHENTICATOR.lost.next}</p>
            <p className="measure text-muted-foreground">{AUTHENTICATOR.lost.now}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                className="max-sm:w-full"
                onClick={() => setDoing("set-up")}
              >
                {AUTHENTICATOR.lost.setUp}
              </Button>
              <Button className="max-sm:w-full" onClick={() => setDoing("off")}>
                {AUTHENTICATOR.lost.off}
              </Button>
            </div>
            <div className="grid gap-1 border-t border-border pt-3">
              <div>
                <Button
                  variant="quiet"
                  className="-ms-3"
                  onClick={() => {
                    app.say(AUTHENTICATOR.lost.kept, { text: AUTHENTICATOR.lost.laterNote });
                    app.client.settleLostAuthenticator();
                  }}
                >
                  {AUTHENTICATOR.lost.later}
                </Button>
              </div>
              <p className="measure text-sm text-muted-foreground">
                {AUTHENTICATOR.lost.laterNote}
              </p>
            </div>
          </>
        )}
      </Panel>
    </main>
  );
}
