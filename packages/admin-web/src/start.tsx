import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.js";
import { watchAppearance } from "./appearance.js";
import type { AdminClient } from "./data/client.js";

export function start(client: AdminClient): void {
  const root = document.getElementById("root");
  if (root === null) return;
  watchAppearance();
  createRoot(root).render(
    <StrictMode>
      <App client={client} />
    </StrictMode>,
  );
}
