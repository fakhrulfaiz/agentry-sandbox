# Desktops

A desktop is a sandbox with a screen: a taskbar, a browser, a terminal and files, at 1280x800. You can watch it live and take control, and an agent can use it with the mouse and keyboard.

On the page choose **Desktop** in **New sandbox**. From a program, use the image `ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1` and set `DISPLAY`:

```sh
curl -X POST $URL/v1/sandboxes -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"name":"desk","template":{"image":"ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1","env":{"DISPLAY":":99"}}}'
```

## The screen

All of these are ports of the sandbox, reached through `$URL/v1/sandboxes/$ID/ports/...` with your key:

| Address | |
|---|---|
| `6081/screen.png` | The screen now. `6081/screen.json` is its size |
| `6081/stream.mjpg?fps=5` | The screen live, 1 to 15 pictures a second |
| `6081/control` (GET, POST) | Who is in control. While a person is, the agent's tools refuse |
| `6081/input` (POST) | Mouse and keyboard. 409 `not_in_control` without control |
| `6080/` (WebSocket) | VNC, for noVNC |

`GET /v1/sandboxes/{id}/screen` gives a small picture without waking the sandbox.

## From an agent of your own

Claude Code and other MCP clients [connected to this service](using.md#from-an-agent-mcp) can use a desktop while you watch. Give them the skill, which tells them how:

```sh
npx skills add fakhrulfaiz/agentry-sandbox     # or copy skills/agentry-sandbox to ~/.claude/skills/
```

Then ask, for example, "open example.com on a desktop and tell me what you see". The agent starts a desktop and opens a window for you with only its screen: `/#/screen/<sandbox id>`. The address holds no key; you sign in once, as on the page.

- The agent clicks by name ("the Save button"), in the browser and in other apps: `desktop_read` gives the words and parts of the window in front. An app that does not tell its parts is used by positions in the picture. A position is refused when the screen has changed there since, and a desktop made before 2026-12-25 knows names only in the browser. `desktop_steps` does up to 10 things with one call.
- While you have control, these tools refuse. That is a rule, not a wall: the agent can also run commands in that sandbox. Put nothing in it that the agent must not see.
- The agent never gets the tool that types secrets. Sign in yourself with **Take control**.
- A page can try to give the agent orders. For pages you do not trust, let the desktop reach only listed sites: ask for `allowed_sites`.
- Is the page behind another address, such as a proxy? Set [`AGENTRY_SANDBOX_PUBLIC_URL`](settings.md#the-service).

## What the agent uses

An agent in Agentry uses these directly:


- `desktop-mcp.mjs`, an MCP server in the image: look at the screen, click, type, scroll, open an app, and type a secret without seeing it.
- The browser itself over DevTools on `127.0.0.1:9222`, with Playwright MCP, which is in the image.

## Another browser

Chromium is always there. An admin can allow Chrome, Edge, Brave and Firefox: `PUT /v1/admin/desktop` with `{ "allowed_browsers": ["chrome","edge","brave","firefox"] }`. Then choose one for a desktop:

```sh
curl -X PUT $URL/v1/sandboxes/$ID/desktop-browser -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"browser":"brave","firefox":true}'
```

It counts from the next start, which downloads the browser from its maker (about a minute; their terms apply; Chrome and Edge only on amd64). If that fails, Chromium starts; the log is `/tmp/agentry-desktop.log`. Firefox comes beside the main browser, and agents do not use it. In a template, set `AGENTRY_DESKTOP_BROWSER` and `AGENTRY_DESKTOP_FIREFOX=1` in `env`.

## Recording

`POST /record/start?id=<id>` and `POST /record/stop` on port 6081, only from inside the sandbox, write `~/.agentry-recordings/<id>.mp4` and `<id>.steps.jsonl`. Typed text is never written. It pauses while a person has control, stops at 30 minutes or 300 MB, and keeps recordings for 7 days.

## Faster starts

- **Sleep instead of stop:** see [the life of a sandbox](using.md#the-life-of-a-sandbox).
- **Ready-made desktops:** `AGENTRY_SANDBOX_WARM_POOL=ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1=1` keeps one prepared on the default place. A new desktop takes it when its template asks for nothing more than that image, `env` and network. They count against nobody's limits.
- **Kept browser profiles:** `profile_key` on a create (letters, digits, `_`, `-`) keeps the browser's sign-ins in a volume of that owner. The same key gives the same profile, also in a new sandbox. The service never deletes it. Docker places only.

## Your own desktop image

Any image may have a script `/etc/agentry/on-start`. It runs in the background as `agent` at every start, and must be safe to run again. What the image sets with `ENV` does not reach programs started by the service, so put `DISPLAY=:99` in the template's `env`.
