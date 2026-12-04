import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Browser, type Look, type Page } from "./chrome.js";
import type { Place } from "./places.js";

export interface Demo {
  readonly browser: Browser;
  readonly url: (scene: string, page: string, more?: string) => string;
  readonly stop: () => Promise<void>;
}

export async function startDemo(): Promise<Demo> {
  // The build has its own types; only this one function of it is used.
  const file = new URL("../build/serve.js", import.meta.url).href;
  const { serve } = (await import(file)) as {
    serve: (folder: string, port: number, under?: string) => Promise<Server>;
  };
  const under = "/some/path/";
  const server = await serve("demo", 0, under);
  const { port } = server.address() as AddressInfo;
  const browser = await Browser.start();
  return {
    browser,
    url: (scene, page, more = "") =>
      `http://127.0.0.1:${port}${under}?bar=0&latency=0&scene=${encodeURIComponent(scene)}${more}#/${page}`,
    stop: async () => {
      await browser.stop();
      server.closeAllConnections();
      server.close();
    },
  };
}

export async function goTo(
  page: Page,
  demo: Demo,
  place: Place,
  look: Look,
  more = "",
): Promise<void> {
  await page.look(look);
  await page.open(demo.url(place.scene, place.page, more));
  await page.settle();
  for (const step of place.steps) {
    if ("click" in step) await page.click(step.click, step.words);
    else if ("press" in step) await page.press(step.press, { ctrl: step.ctrl === true });
    else if ("type" in step) await page.type(step.type);
    else await new Promise((r) => setTimeout(r, step.wait));
  }
  await page.settle();
}
