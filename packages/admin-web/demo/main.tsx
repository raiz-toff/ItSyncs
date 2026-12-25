/**
 * The demo: the same page with invented data. `?scene=`, `?latency=`, `?fail=` and `?dir=` choose what
 * it shows. The bar at the top is not part of the page, and `?bar=0` leaves it out.
 */

import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "#src/app.js";
import { watchAppearance } from "#src/appearance.js";
import { FakeAdminClient } from "./fake.js";
import { ALL_SCENES, MAIN_SCENES, SIGNED_OUT_WITH_APP, scene } from "./scenes.js";

const query = new URLSearchParams(location.search);
const chosen = scene(query.get("scene") ?? "fine");
const fail = query.get("fail");
const client = new FakeAdminClient(chosen.snapshot, {
  latencyMs: Number(query.get("latency") ?? 250),
  startLoading: query.get("start") === "loading",
  manyFiles: chosen.name === "thousand",
  fail: fail === null ? null : fail === "no-answer" ? "no-answer" : { refused: fail },
  missing: (query.get("missing") ?? "").split(",").filter((k) => k !== ""),
  offered: chosen.offers ?? (query.get("offers") ?? "").split(",").filter((k) => k !== ""),
  deleted:
    chosen.name === "thousand"
      ? "many"
      : chosen.name === "long"
        ? "long"
        : chosen.name === "one"
          ? "none"
          : "few",
  pairStateFails: query.get("pairing") === "fails",
  proofOld: query.get("proof") === "old",
  authenticator: chosen.name === SIGNED_OUT_WITH_APP || query.get("app") === "on",
  finds: query.get("finds"),
});
document.documentElement.dir = query.get("dir") ?? "ltr";
// For the checks: they see what was asked of the server, and can take it away.
Object.assign(window, { demoClient: client });

function Bar(): ReactNode {
  const others = ALL_SCENES.filter((s) => !MAIN_SCENES.includes(s));
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border bg-sidebar px-4 py-1 text-sm text-muted-foreground">
      <label htmlFor="demo-scene" className="font-medium">
        Demo scene:
      </label>
      <select
        id="demo-scene"
        defaultValue={chosen.name}
        className="min-h-target min-w-0 rounded-sm border border-input bg-card px-2 text-foreground shadow-lift"
        onChange={(e) => {
          query.set("scene", e.target.value);
          location.search = query.toString();
        }}
      >
        <optgroup label="Main">
          {MAIN_SCENES.map((s) => (
            <option key={s.name}>{s.name}</option>
          ))}
        </optgroup>
        <optgroup label="Every other state">
          {others.map((s) => (
            <option key={s.name}>{s.name}</option>
          ))}
        </optgroup>
      </select>
    </div>
  );
}

const root = document.getElementById("root");
if (root !== null) {
  watchAppearance();
  createRoot(root).render(
    <>
      {query.get("bar") === "0" ? null : <Bar />}
      <App client={client} />
    </>,
  );
}
