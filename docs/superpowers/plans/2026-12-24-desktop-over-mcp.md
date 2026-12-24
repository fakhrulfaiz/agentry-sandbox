# A desktop for agents outside Agentry: plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Claude Code starts a desktop through `/mcp`, uses it, and opens a window in which the person watches.

**Architecture:** New tools in the service run the image's own `desktop-mcp.mjs` once per call through envd and pass its picture on. The page gets an address for one screen. A skill tells the agent how to use both.

**Tech Stack:** TypeScript, Vitest, React and Vite (`web/`), envd.

**Spec:** `docs/superpowers/specs/2026-12-24-desktop-over-mcp-design.md`

## Global Constraints

- The desktop image does not change. Agentry's API and web app do not change.
- `/mcp` stays stateless. `type_secret` is never offered, and the program never gets `DSH_SECRETS_DIR`.
- No key in `screen_url`.
- No new dependencies. `CHANGELOG.md` gets a dated line. No AI attribution anywhere.
- Commit only when the user asks.

## Review Focus

1. Text or an address with quotes, `$()`, backslashes or line breaks: arrives unchanged, runs nothing (Task 1).
2. A desktop that was stopped or asleep: the first call waits for its screen instead of failing (Task 1).
3. A sandbox that is not a desktop: a clear answer, not a Node error (Task 1).
4. A `Host` header with odd characters: never ends up in `screen_url` (Task 1).
5. The link opened while signed out, or for a sandbox that is gone: sign in and come back; or a plain sentence (Task 2, by hand).

### Task 1: The tools

**Files:** create `src/mcp/desktop.ts`, `tests/mcp-desktop.spec.ts`; modify `src/mcp/handler.ts`, `src/http/server.ts`, `src/config.ts`, `tests/owner-keys.spec.ts`

**Interfaces, produced:**
- `DESKTOP_TOOLS: Tool[]` with `desktop_start`, `desktop_screenshot`, `desktop_open`, `desktop_click`, `desktop_type`, `desktop_key`, `desktop_scroll`, `desktop_drag`, `desktop_move`
- `Tool.run(api, args, ctx: { page: string })`; a tool that has a picture returns `new Shown(value, { data, mimeType })`
- `pageUrl(publicUrl: string | null, host: string | undefined, self: string): string`
- `SandboxConfig.publicUrl: string | null` from `AGENTRY_SANDBOX_PUBLIC_URL` (`http` or `https`, no slash at the end)

- [x] Tests first, with an `api` whose envd runs the script in a real `sh`, and small stand-ins for `node`, `curl` and `chromium-agentry` in `PATH`:
  - `desktop_type` with `it's "$(touch X)" \n $HOME` reaches the program as exactly that text, and `X` is not made
  - `desktop_open` with `https://a.test/?q='$(touch X)'` starts the browser with one argument; `file:///etc/passwd` and `javascript:1` are refused before anything runs
  - `desktop_open` with a `url` while the control answer says `person`: refused, the browser is not started
  - no `desktop-mcp.mjs`: the error names `desktop_start`
  - the program sees no `DSH_SECRETS_DIR`
  - `desktop_start` without `id` creates with the desktop image and `DISPLAY=:99`, and gives `screen_url` `<page>/#/screen/<id>`
  - `pageUrl`: the setting wins; a good `Host` is used; `evil"><x` falls back to the service's own address
- [x] In `owner-keys.spec.ts`: the list of tools has the new names and no `type_secret`; another owner's desktop is an error
- [x] Implement. One script per call: check the image, wait for `127.0.0.1:6081/screen.json` for 30 seconds at most, then `printf '%s\n' <one JSON-RPC line> | env -u DSH_SECRETS_DIR DISPLAY=:99 node <server>`. Exit codes 44 (no desktop), 45 (no screen), 46 (a person has control)
- [x] `pnpm typecheck` and `pnpm test` pass

### Task 2: The page with one screen

**Files:** create `web/src/components/one-screen.tsx`; modify `web/src/app.tsx`, `web/src/lib/api.ts`; build `src/page/`

**Interfaces:** `OneScreen({ id }: { id: string })`; `api.get(id): Promise<Sandbox>`. `App` shows it for `#/screen/<id>` once somebody is signed in, also after a `hashchange`.

- [x] Running: name, `Screen`, and the title of the tab is the name. Stopped: **Start**. Being made: a spinner. 404: "This desktop does not exist, or it is not yours."
- [x] `cd web && pnpm lint && pnpm build` pass

### Task 3: The skill and the docs

**Files:** create `skills/agentry-sandbox/SKILL.md`; modify `docs/using.md`, `docs/desktops.md`, `docs/tutorial.md`, `docs/settings.md`, `README.md`, `CHANGELOG.md`

- [x] The eight points of Part 3 of the spec, in this order
- [x] What the spec leaves for later goes to `~/code/agentry-web/docs/backlog.md`

### Task 4: Try it on the real service

- [x] A second copy of the service on another port with its own data folder, so the running one is not touched
- [x] `desktop_start`, `desktop_open` on a website, `desktop_click`, `desktop_type` through `/mcp`; look at the pictures
- [x] The page `#/screen/<id>` in a browser: signed out, signed in, stopped and started, control taken while a tool acts
- [x] `explorer.exe` with a link that has a `#`
- [x] Remove what was made
