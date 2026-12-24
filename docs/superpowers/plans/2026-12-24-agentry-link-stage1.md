# Agentry Link, stage 1: the stream

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Tick windows in a small Windows app, and see them live on the page of Agentry Sandbox.

**Architecture:** The app (Electron) opens one WebSocket to the service and sends the list of ticked windows. When somebody watches one, it captures and encodes it (WebCodecs) and the service passes the video on, unread and unstored. The page decodes it onto a canvas.

**Tech Stack:** Node 24 and `ws` 8.18.2 (service), React (page), Electron 44.11.5, `koffi` 3.5.1 (MIT, asks Windows which program a window belongs to), WebCodecs.

**Spec:** `docs/superpowers/specs/2026-12-24-agentry-link-design.md`. Later stages (control, tools, package) get their own plans.

**Tried first (2026-12-24, Windows 11, this PC; a window of the same program, which Electron captures in a faster way):** 15 pictures a second from a window of 1232x832, also when covered; about 14 ms to encode and decode; 0.2 to 0.3 Mbit/s for a simple page. A minimized window is not offered by Windows; a closed one is told apart with `IsWindow`.

## Global Constraints

- Nothing is ticked at the start, after a restart, or by itself. Only the app ticks.
- The address is `https`, or `http` on this computer. Nothing else.
- The service keeps the SHA-256 of a computer's key, never the key; it never stores titles or video.
- Another owner's computer is a 404. The computer's key opens only its socket.
- Exact dependency versions. No commit without the user asking.

## Review Focus

1. The service restarts while a window is watched: the app connects again and the page shows it again, without a click.
2. A slow viewer: pictures are left out until the next whole one; nobody else waits.
3. The window is closed, or its number goes to another program: unticked at once.
4. Stop crosses a list of windows on its way: the old list must not bring the windows back.
5. The window changes its size while it is watched: the picture goes on.

## The words on the wire

App to service, JSON: `{type:'windows', stops, windows:[{id, title, app, minimized}]}`, `{type:'video', window, codec, width, height}`, `{type:'gone', window}` (cannot be shown now). Binary: `window id` (12 bytes ASCII), `1` for a whole picture or `0`, time in microseconds (float64, big-endian), then the picture.
Service to app: `{type:'hello', name}`, `{type:'watch'|'unwatch'|'whole', window}`, `{type:'stop', stops}`.
Service to a viewer: `{type:'video', codec, width, height}`, `{type:'state', state:'waiting'|'minimized'|'closed'}`, and the binary messages from the flag on.

### Task 1: The service

**Files:** create `src/computers.ts`; modify `src/http/server.ts`, `openapi/agentry-sandbox.yaml`; test `tests/computers.spec.ts`

**Interfaces:** `createComputers(store, now?)` with `newCode(owner)`, `redeem(code, name)`, `list(owner)`, `remove(owner, id)`, `stop(owner, id)`, `accept(key, req, socket, head)`, `watch(owner, id, window, req, socket, head)`, `close()`.

- [x] Tests: a code works once, not after 10 minutes, and 5 wrong ones close the door for a minute; the key opens no other route; another owner gets 404 for each route and the live view; `watch` is sent for the first viewer and `unwatch` after the last; a new viewer gets nothing before a whole picture; a list sent before Stop is ignored; bad messages end the connection
- [x] Implement, `pnpm typecheck`, the tests, `openapi-drift`

### Task 2: The page

**Files:** create `web/src/components/computers.tsx`, `web/src/components/window-live.tsx`; modify `web/src/views.tsx`, `web/src/lib/api.ts`; build `src/page/`

- [x] **Computers**: Connect a computer (address, code), the computers with their windows, Stop, Remove. A window live, full screen, and what is wrong when it is not
- [x] `pnpm lint`, `pnpm build`

### Task 3: The app

**Files:** `link/`: `main.mjs`, `address.mjs`, `shares.mjs`, `connection.mjs`, `windows.mjs`, `keep.mjs`, `preload.cjs`, `ui/`, `capture/`, `electron-builder.config.mjs`; tests `link/tests/*.node-test.mjs`

- [x] Tests: the address rule; ticking, a closed window, a number that went to another program, Stop, a restart; connecting again
- [x] The app: connect with a code, tick windows, Stop (button, tray, Ctrl+Alt+S), the tray icon shows when somebody watches
- [x] Build it for Windows with electron-builder from WSL

### Task 4: Try it

- [x] On this PC's Windows against a second service: my own test window through the whole path into a browser, with a picture; Stop from both sides; the service restarted; the window covered, resized, minimized, closed
- [x] Docs, `CHANGELOG.md`, the backlog, the folder in Downloads

## Result (2026-12-24)

Tried on Windows 11 with the built app, a window of another program and Edge: connect, wrong code and wrong address, watch (picture after about 1 s), covered, resized, minimized, closed, Stop in the app and on the page, service restarted, app restarted, computer removed. All as designed. The rate was about 4 pictures a second, because the screen of the laptop was off and Windows itself updated only 4 times a second. **Not measured: the rate with the screen on. Not tried: Ctrl+Alt+S, a covered Chrome window, an address on another computer.**

## Claude's tools (2026-12-24)

Built after stage 1, straight from the design. New words on the wire: the app says `acts: true` and `parent` (for a dialog) in `windows`, and answers `done { ask, problem }` or `done { ask, title, app, text?, note?, picture? }`; the service asks `act { ask, window, action: { do, … } }`.

Tried on Windows 11 through `/mcp` with the packed app, a WinForms window and Chrome: read, type, replace, click by part and by position, keys, scroll, a dialog that opens and closes, Stop during typing (it broke off, and the waiting action never ran), a window that is not ticked, the Windows key, and the front switch off. Excel too: a real Claude made a table with totals and a bold header. **Not tried: Word, PowerPoint and Outlook, menus that are windows of their own, Ctrl+Alt+S, Stop on the page during an action, another computer.**
