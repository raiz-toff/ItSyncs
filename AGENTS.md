# ItSyncs — Agent Guidelines & Design System

## Design System Mandate (Standalone Product System)
- **Do NOT apply `raiz-toff/PersonalDesignSystem`** to `ItSyncs`. `ItSyncs` has its own dedicated **Precision Infrastructure Design System** inspired by Linear, Tailscale, and Vercel.
- **Curated Precision Infrastructure Themes (`packages/admin-web/styles/sets.css`, `src/appearance.ts`)**:
  - 6 WCAG AA verified colour themes, each supporting **Light**, **Dark**, and **System** (`data-mode="light" | "dark"`, `data-set="<id>"`, `color-scheme: light dark`):
    1. `carbon-cyan` (**Carbon & Cyan**, default) — pure carbon/alabaster neutrals + signature ItSyncs Petrol-Cyan (`#0d5e6e` / `#5ec8da`).
    2. `cobalt-slate` (**Cobalt & Slate**) — cool architectural slate + Linear/Tailscale Cobalt-Indigo (`#2554c7` / `#7ba4ff`).
    3. `obsidian-violet` (**Graphite & Violet**) — studio graphite + Amethyst-Violet (`#5b3ec8` / `#b29cff`).
    4. `terminal-emerald` (**Terminal & Emerald**) — mineral dark/stone + Signal Emerald (`#0b6b49` / `#5cd69d`).
    5. `stone-copper` (**Stone & Copper**) — warm architectural limestone/iron + Copper-Amber (`#8c4a08` / `#f0a952`).
    6. `pure-monochrome` (**Pure Monochrome**) — Vercel-inspired pure Ink & Snow (`#171717` / `#ededed`).
  - Selectable via live mini-workspace preview tiles in **Settings -> Appearance** (`SetPicker`) and via **`Ctrl K` Command Palette**.
- **Visual Direction & Surfaces**:
  - **Precision Infrastructure Craft**: Neutral architectural carbon/graphite surfaces in dark mode (`#0b0d10` canvas, `#111418` card, `#161a20` raised popover, `#07090b` sunken well) and crisp alabaster/white surfaces in light mode (`#f6f7f9` canvas, `#ffffff` card/popover, `#eceef2` sunken well).
  - **Signature Sync Accent**: Precision Petrol-Cyan (`#0d5e6e` light / `#5ec8da` dark) harmonized with the ItSyncs sync-loop mark (`--logo-*`), paired with crisp `1px` hairlines (`--ui-border`) and high-contrast interactive edges (`--ui-border-strong` >= `3:1` contrast).
  - **Semantic Status Signals**: Every status badge pairs an icon + `Status: ` screen-reader prefix + clear label across `good` (emerald), `attention` (amber), `stopped` (crimson), `info` (cyan-blue), and `quiet`/`busy` (neutral).
- **Typography**:
  - Sans (`--ui-font-sans`): `"Inter", "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI Variable", "Segoe UI", system-ui, Roboto, sans-serif` with OpenType features `"cv02", "cv03", "cv04", "cv11"`.
  - Mono (`--ui-font-mono`): `"JetBrains Mono", "Geist Mono", "SF Mono", "Cascadia Code", ui-monospace, Menlo, Consolas, monospace` with `tabular-nums` on metrics/timestamps.
  - Strict zero-network CSP (`default-src 'none'`; no `@import`, `@font-face`, or `url(...)` in compiled CSS, and no inline `<style>` or `style="..."` in static HTML).
- **Grid, Radii, Motion & Accessibility Invariants (`packages/admin-web/browser/audit.ts`)**:
  - **Spacing steps (`px`)**: `0, 4, 8, 12, 16, 24, 32` (`--ui-space-1` through `--ui-space-8`). Keep spacing tokens in `px` so `130%` text zoom preserves exact layout rhythm.
  - **Radii (`px`)**: `0, 4, 6, 8, 12` (`--ui-radius-xs: 4px`, `--ui-radius-s: 6px`, `--ui-radius-m: 8px`, `--ui-radius-l: 12px`) plus `999px` (`rounded-full`).
  - **Type scale (`px` at 100%)**: `12, 13, 15, 17, 20, 24, 30`.
  - **Motion**: Only `opacity` and `transform` (`translate`, `scale`) may transition (`150ms–250ms`, `cubic-bezier(0.2, 0, 0, 1)`). Hover background/border changes are instant (`0ms`).
  - **Logical RTL properties**: Always use logical Tailwind utilities (`ps-`, `pe-`, `ms-`, `me-`, `start-`, `end-`, `text-start`, `text-end`, `border-s`, `border-e`), never `pl-`/`pr-`/`ml-`/`mr-`/`left-`/`right-`.
  - **Contrast & Targets**: `>= 4.5:1` for all text, `>= 3.0:1` for interactive input/button edges and icons, `>= 44px` touch targets (`36px` in compact mouse density), at most one visible `[data-variant="primary"]` per top layer, and `>= 32px` separation around destructive buttons.

## Frequent Gotchas & Build Notes
1. **Node.js Version in WSL (`engine-strict=true`)**:
   - *Error*: `EBADENGINE Unsupported engine` with `/usr/bin/node` (`v22.22.1`) because `ItSyncs` requires Node `>=24.19.0 <25 || >=26.13.1 <27` (uses built-in `node:sqlite`).
   - *Fix*: Node `v24.22.3` is installed in WSL at `~/.local/node-v24.22.3-linux-x64/bin` and symlinked into `~/.local/bin`. Prepend `PATH=$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH` in non-interactive WSL commands (do not `export PATH=...:$PATH` on one line when Windows `PATH` entries contain spaces).
2. **Rebuilding Live Dev Servers**:
   - Run `npm run try` (or `npm run admin:build`) inside WSL so `@esbuild/linux-x64` runs natively on ext4.
   - **Important**: `packages/server-app/src/admin/web-files.ts` (`WebFiles.read`) reads `dist/web` into memory **once at server startup**. Whenever you rebuild `admin-web`, restart `node dist/try/server.mjs start` (`http://localhost:8080`) so the live server serves the updated assets.
   - Live server: `node dist/try/server.mjs start` (`http://localhost:8080`).
   - Interactive UI demo server: `node packages/admin-web/dist/build/serve.js demo 4173` (`http://localhost:4173`).
3. **Obsidian Modal Action Overflow on Mobile & Desktop (`packages/obsidian-host/src/native.ts`)**:
   - *Issue*: Putting 3+ buttons into one `new api.Setting(contentEl)` causes Obsidian's non-wrapping `.setting-item-control` (`justify-content: flex-end`, `overflow-x: hidden`) to push left-side primary CTAs (such as `"Start first sync"`) to negative X coordinates off-screen on mobile (`320px–430px`).
   - *Fix*: Always split dialog actions via `dialogButtonRows`: 1 button per `Setting` row on mobile (`api.Platform.isMobile === true`), and on desktop at most 2 non-link buttons per row with `style === "link"` and `style === "danger"` actions on their own `Setting` rows.
4. **Plugin CSS Scope & Host DOM Boundaries (`packages/ui/styles/device.css`, `packages/plugin`)**:
   - *Error*: `structure.test.ts` fails if any selector in `packages/ui/styles/device.css` (other than `.itsyncs-row-button`) is not prefixed by `.itsyncs-root`.
   - *Error*: `packages/plugin/src/` compiles with pure ES `lib` (no `URL`, `URLSearchParams`, `window`, or `navigator`), and `plugin-e2e` `FakeNode` / `fake-obsidian.ts` only implements standard DOM (`createElement`, `appendChild`, `replaceChildren`) and defines `Modal.onOpen` / `Modal.onClose` as instance properties rather than prototype methods.
   - *Fix*: Keep browser/WebView APIs (such as `BarcodeDetector` + `getUserMedia`) in `packages/plugin/obsidian/main.ts` behind `InterfaceEnvironment`, use standard DOM methods, and assign `modal.onOpen = ...` / `modal.onClose = ...` on `new obsidian.Modal(app)`.
5. **Selective-Sync Mid-Pull-Page Rule Consistency (`packages/device-core/src/pull/pages.ts`)**:
   - *Error*: Switching `state.capabilities.rules` mid-pull-page when `state.events.length === 0` breaks `INV-2` / `INV-7` (`seed 310`) because filesystem `watcher-delay` can leave a pre-exclusion user save on disk whose `vault-event` has not arrived yet, causing Rule 2 (`recordable`) to skip recording it.
   - *Fix*: Only pause a pull page for `awaitsRules` when a post-change `create`/`modify` event in `state.events` already names the next entry's path (`seed 141`), and read updated rules once `state.page === null`.
6. **Sub-Project Test Compilation (`packages/*/test/tsconfig.json`)**:
   - *Issue*: `npx tsc -b packages/server-app` only compiles `src/`, leaving `dist/test/*.test.js` stale.
   - *Fix*: Run root `npm run build` (`tsc -b`) or `npx tsc -b packages/<pkg>/test` before running `node --test packages/<pkg>/dist/test/*.test.js`.
