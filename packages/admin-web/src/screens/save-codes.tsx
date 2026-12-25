/** Mandatory recovery-codes confirmation gate before entering the workspace. */
import { type ReactNode, useEffect, useRef } from "react";
import { useApp, useFacts } from "../app-state.js";
import { Logo } from "../components/logo.js";
import { Panel } from "../components/parts.js";
import { RecoveryCodes } from "../components/recovery-codes.js";
import { Button } from "../components/ui/button.js";
import { ACCOUNT, CODES } from "../words.js";

export function SaveCodes(): ReactNode {
  const app = useApp();
  const { account } = useFacts();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    document.title = `${CODES.title}, ItSyncs`;
    title.current?.focus();
  }, []);
  const why = (account?.codesLeft ?? 0) === 0 ? CODES.gate.none : CODES.gate.again;
  return (
    <main id="main" className="mx-auto grid max-w-[560px] gap-4 px-4 py-8">
      <p className="flex items-center gap-2 text-md font-semibold tracking-tight">
        <Logo className="size-[28px]" joining />
        <span>ItSyncs</span>
      </p>
      <Panel className="grid gap-4 p-4 sm:p-6">
        <h1 ref={title} tabIndex={-1} className="text-xl font-semibold tracking-tight outline-none">
          {CODES.title}
        </h1>
        <RecoveryCodes
          intro={[why, CODES.gate.safe]}
          make={CODES.show}
          onDone={() => app.say(CODES.saved)}
        />
        <div className="border-t border-border pt-3">
          <Button
            variant="quiet"
            className="-ms-3"
            onClick={() =>
              void app.client.signOut(false).then((answer) => {
                if (answer.kind !== "done") {
                  app.say(ACCOUNT.notSignedOut, { tone: "attention", ms: null });
                }
              })
            }
          >
            Sign out
          </Button>
        </div>
      </Panel>
    </main>
  );
}
