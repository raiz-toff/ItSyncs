/**
 * The step before anything else while the owner has no saved recovery codes: an admin from before
 * there were any, a reset with the server's code, or a set that was never typed back.
 * Answers (constitution X): What do I do? Is my data safe?
 */
import { type ReactNode, useEffect, useRef } from "react";
import { useApp, useFacts } from "../app-state.js";
import { Logo } from "../components/logo.js";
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
      <p className="flex items-center gap-2 pb-4 text-md font-bold">
        <Logo className="size-[32px]" joining />
        ItSyncs
      </p>
      <h1 ref={title} tabIndex={-1} className="text-xl font-bold tracking-tight outline-none">
        {CODES.title}
      </h1>
      <RecoveryCodes
        intro={[why, CODES.gate.safe]}
        make={CODES.show}
        onDone={() => app.say(CODES.saved)}
      />
      <div className="border-t border-border pt-4">
        <Button
          variant="quiet"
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
    </main>
  );
}
