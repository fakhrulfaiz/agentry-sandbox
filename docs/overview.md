# Agentry Sandbox: what it is

Agentry Sandbox is a small service that creates **isolated Linux machines on demand** and lets the Agentry API run commands and move files in them. It does not run agents. The Agentry API (`dsh-agents-api`) runs DeepSeek Harness (DSH); when a chat is attached to a sandbox, DSH's tools (bash, file edits, search, jobs, subagents) run inside the sandbox instead of on the API host.

```
Agentry Web (browser)  →  Agentry API (DeepSeek Harness)  →  Agentry Sandbox (this service)  →  a sandbox
 UI only, no credentials     sessions, environments,            authenticates, enforces limits,     container / VM
                             templates; talks to the service    relays to the sandbox's envd
                             with a server-side key
```

Browsers never talk to this service. The API holds the service key, and the service holds the secret that every sandbox's access token derives from.

## What it does

- **Creates and manages sandboxes** for an *owner* (a user): create, start, stop, reset, delete, list. Idle sandboxes are stopped (not deleted) after `AGENTRY_SANDBOX_IDLE_MINUTES`.
- **Runs them on a *place***: Docker on this host, Docker over SSH, a Linux machine over SSH, Podman, Kubernetes, Proxmox, Docker Sandboxes, or hosted E2B or Daytona (see [Places](#places-and-drivers)).
- **Applies a template**: image, system / Python / npm packages, setup commands, environment variables, starter files, network (open, only listed sites through an egress proxy, or off), isolation (standard or gVisor), CPU and memory, GPUs (what a place supports).
- **Keeps a workspace disk** per sandbox. It survives stop and start, and Reset keeps it where the place allows.
- **Enforces limits**: sandboxes per owner, running at once, creates per hour, CPU and memory (see the README). Going over answers `429 quota_exceeded` with the reason. On the page, an admin key shows everything and changes limits live.
- **Guards the network**: sandboxes get outbound internet only; private networks are blocked, and nothing can connect in. There is no SSH and no published port. A template can narrow outbound traffic to a list of sites (an egress proxy per Docker host allows only those hosts and logs what each sandbox reached: `GET /v1/sandboxes/{id}/network-log`) and can ask for gVisor isolation where `runsc` is installed.
- **Relays envd** (below) so callers can run commands, open terminals and read or write files, authenticated per owner.

## The pieces inside a sandbox

| Piece | Where | What it is |
|---|---|---|
| **envd** | its own daemon, port 49983 | E2B's open-source in-sandbox daemon (Apache-2.0, built unmodified from a pinned commit). The service injects it into every sandbox, so any image works as a template (E2B sandboxes ship it already). |
| **DSH runtime** | `/opt/agentry/dsh` | DeepSeek Harness's remote helper plus a Node runtime, injected the same way (see [below](#the-deepseek-harness-helper)). |
| **agent user** | the sandbox's OS | A user named `agent` with passwordless sudo (except on a machine over SSH, where the agent is the SSH login user). |
| **workspace** | `/workspace` on new sandboxes | The sandbox's working disk. Files here show in the web app's Files list. |
| **home** | `/home/agent` | Ordinary home: `pip --user` packages, dotfiles. Not shown in the Files list. |

The default image (`ghcr.io/fakhrulfaiz/agentry-sandbox:1`) is Debian with Python 3, Node 24, pnpm, git, sudo and build tools. Packages, setup commands and installed software live in the container's own disk: they survive stop and start but not delete or Reset (Reset rebuilds the container from its template and keeps the workspace).

### envd: how callers use a sandbox

envd speaks Connect-RPC over HTTP. The service exposes it at `/v1/sandboxes/{id}/envd/*` behind the owner's authentication and the sandbox's own token, so the sandbox never needs an open port. Its services are:

- `process`: start a command (`sandbox_exec`), run an interactive shell with a PTY (the terminals), send input and resize.
- `filesystem`: list, stat, read, write and remove files (Files list, uploads, `sandbox_pull` and `sandbox_push`).
- a file endpoint for the raw bytes.

### The DeepSeek Harness helper

DSH normally runs its tools on the machine it lives on. To run them somewhere else, DSH has *remote providers* for files, processes, terminals and run_code that talk to a small helper process over SSH. We do not use SSH. Instead:

1. The `dsh-runtime` image (`images/dsh-runtime`) holds the helper unmodified from npm (`@deepseek-ai/dsh-ssh`, plus `@deepseek-ai/dsh-ptc-runtime-node` and a Node binary) under `/opt/agentry/dsh`, with a `manifest.json` that records the helper's and the PTC bootstrap's SHA-256 digests.
2. When a sandbox is first provisioned, the service copies that tree into it (as root, atomically, skipped when the same version is already there).
3. When a chat starts, the Agentry API starts the helper through envd (`node /opt/agentry/dsh/.../helper.js`). DSH's requests travel over the helper's stdin and stdout, carried by envd. Program output streams go through small envd processes that pipe to the helper's Unix socket, authenticated end to end with the helper's TLS-PSK key.
4. The API checks the helper's digest against `manifest.json` on every connection, and refuses a mismatch.

That helper is why a chat on a sandbox runs *entirely inside it*: DSH on the host asks the helper to read a file, start bash or open a terminal, and the helper does it in the sandbox. Without it (`AGENTRY_SANDBOX_DSH_RUNTIME_IMAGE=none`) a sandbox still takes commands and files, but the API's DSH tools cannot run there.

## Places and drivers

A **place** is one concrete place sandboxes can run; a **driver** is the code for one kind of place. A driver makes the machine and gets envd reachable; the shared bootstrap (`src/places/bootstrap.ts`) then provisions every kind the same way (agent user, packages, files, setup commands, DSH runtime).

| Kind | What it runs on | Isolation | Reset keeps files |
|---|---|---|---|
| Docker | this host | container wall (default seccomp, dropped capabilities, no bind mounts, limits) | yes |
| Docker over SSH | a remote Docker host | same | yes |
| Machine over SSH | a Linux machine, no container | **none**: the agent is the SSH user, with that user's sudo | no reset |
| This computer | the service's own machine, no container; off by default | **none**: the agent is the user the service runs as | no reset |
| Podman | this host's rootful Podman | like Docker; an owner's sandboxes can reach each other | yes |
| Kubernetes | a pod and a volume in your cluster | the pod's, or gVisor/Kata through a runtime class | see the README |
| Proxmox | a virtual machine of its own | a virtual machine | see the README |
| Docker Sandboxes | Docker's cloud, or `sbx` on this host | a small virtual machine | see the README |
| E2B (hosted) | E2B's cloud | E2B's | no (reset deletes files) |
| Daytona (hosted) | Daytona's cloud | Daytona's | no (reset deletes files) |

Places are added by an admin, under **Places** on this service's page or from Agentry Web: they need credentials (SSH private keys, API keys and tokens) the browser must not hold, so from the web app the key passes once through the web app's server and the Agentry API to this service (like a Vault secret) and is never returned. See [`docs/superpowers/specs/2026-11-25-sandbox-backends-design.md`](superpowers/specs/2026-11-25-sandbox-backends-design.md) for the design and each place's limits. To support another provider (for example Modal), write a driver in `src/places/drivers/` that implements `Driver` (`src/places/driver.ts`) and gets envd reachable inside the sandbox.

## How the Agentry API uses it

- The API's `sandbox` provider maps *environments* to sandboxes. An environment is one sandbox plus its record (name, template, place); a *template* is a saved setup; a *provider* is a kind of backend (`local` or `sandbox`).
- A chat attached to a sandbox environment runs its DSH tools there. Any chat can also manage sandboxes through the `sandbox_*` tools (create, exec, start, stop, delete, `sandbox_pull`, `sandbox_push`); creating or deleting asks the user first.
- The web app shows environments, templates, providers and places, starts and stops sandboxes, browses files, and opens terminals, all through the API.

## Using it from other tools (MCP)

Any MCP client (Claude Code, Cursor, another harness) can use the same sandboxes:

1. On the page, an admin opens **Access keys** and creates a key for a user. It is shown once and stored only as a hash. Use the same user name as in Agentry to share that user's sandboxes and limits.
2. Point the client at `http://<host>:<port>/mcp` (streamable HTTP, JSON responses) with `Authorization: Bearer <key>`. For Claude Code: `claude mcp add --transport http sandbox http://<host>:<port>/mcp --header "Authorization: Bearer <key>"`.
3. Tools: `sandbox_list`, `sandbox_create`, `sandbox_start`, `sandbox_stop`, `sandbox_delete`, `sandbox_exec`, `sandbox_read_file`, `sandbox_write_file`, `sandbox_snapshot` (waits up to 10 minutes for `ready`), `sandbox_restore`, `sandbox_list_snapshots`, `sandbox_delete_snapshot`.

A key acts only as its owner, on `/v1` as well as `/mcp`. The endpoint calls this service's own public API with the caller's key, so limits, the egress guard and per-owner scoping apply as for any caller. A sandbox made through MCP is a plain sandbox: it appears under **All sandboxes**, but Agentry Web lists *environments* (records in the Agentry API), so it does not show there unless the API adopts it. Interactive terminals are not offered over MCP.

## What it does not do

- No SSH or inbound ports into a sandbox. Snapshots are described in the README ("Snapshots").
- No Modal places yet, and no Podman on another machine. It starts and stops a machine [at AWS](../README.md#a-machine-at-aws-or-at-any-other-provider), but not at other providers, and it never makes or deletes one there.
- Machine-over-SSH places are not isolated; E2B and Daytona resets delete all files.
- It does not run DeepSeek Harness itself, store chats, or hold user accounts: owners come from the Agentry API.

## Faster desktops: freeze, warm pool, profiles

- **Freeze when idle.** A running sandbox idle for `AGENTRY_SANDBOX_PAUSE_MINUTES` (default 5; `0` is off) is frozen with `docker pause` (Docker and Docker-over-SSH places): memory, windows and half-filled forms stay, it still shows as `running`, and it uses no CPU. Any use thaws it first (envd and port calls, exec, files, touch, snapshot, start, stop, reset, delete); after `AGENTRY_SANDBOX_IDLE_MINUTES` the sweep stops it as before. A sandbox with an open connection is never frozen. On startup a container found frozen stays frozen and is recorded so.
- **Warm pool.** `AGENTRY_SANDBOX_WARM_POOL=ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1=1` keeps that many sandboxes on the default place, created and provisioned from that image and then stopped, owned by nobody (owner `__agentry_pool__`: not in any owner's list, not counted against limits, visible under **All sandboxes**). A create whose template is the same image with no packages, setup commands, files, GPUs, resources or custom workspace path claims one instead of building: the record moves to the owner (the store is the source of truth, since Docker labels cannot change), the container moves to the owner's network, and it starts with the owner's env and network setting. The pool refills after a claim and at startup, and replaces entries whose image was rebuilt under the same tag or is no longer in the setting. A create that passes a `profile_key` never claims (a volume cannot be mounted on an existing container); it builds as usual.
- **Profile volume.** `profile_key` on `POST /v1/sandboxes` (`^[A-Za-z0-9_-]{1,64}$`) mounts the Docker volume `agentry-profile-<first 16 hex of sha256(owner:key)>` at `/home/agent/.agentry-profiles`. The same owner and key always get the same volume; it survives stop, reset, delete and a brand-new sandbox, and is never removed by the service. `GET` returns `profile_key` when set. Other places ignore it.

## Desktop image

`ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1` (`images/sandbox-desktop`) is the standard image plus Chromium and Playwright MCP (same pinned version and `/opt/ms-playwright` as the browser image, without the headless shell) plus a virtual screen: TigerVNC Xvnc on display `:99` (1280x800x24), the openbox window manager and a screenshot server on port **6081** (`GET /screen.png` is the screen now as a PNG, `GET /screen.json` is `{ "width": 1280, "height": 800 }`; reach it through the port proxy, `/v1/sandboxes/{id}/ports/6081/screen.png`). Also `GET /stream.mjpg` (live MJPEG, `?fps=` 1-15), `GET/POST /control` and `POST /input` (a person takes control; 409 `not_in_control` otherwise), a tint2 taskbar (Browser, Terminal, Files, Text editor), a persistent browser (bundled Chromium, profile `~/.config/agentry-chromium`, DevTools on 127.0.0.1:9222; or Google Chrome, see below), `desktop-mcp.mjs` (stdio MCP server for agents) and VNC over WebSocket on port 6080 (websockify to Xvnc, which is also the screen and listens on a Unix socket only; the port proxy upgrades WebSocket connections). A headed Chromium started with `DISPLAY=:99` shows on that screen. envd is the container's entrypoint, so the desktop is started by the image's `/etc/agentry/on-start`, which the bootstrap runs in the background as `agent` on every start of a sandbox (processes started through envd do not survive a stop); it is safe to run again. Any image may ship that script. envd processes do not get the image's `ENV`, so a template that runs headed browsers should set `DISPLAY=:99` in its `env`.

Desktop recording (Replay): `POST /record/start?id=<id>` and `POST /record/stop` on 6081 (loopback only; the API runs `curl` in the sandbox) write `~/.agentry-recordings/<id>.mp4` (5 fps H.264, fragmented) and `<id>.steps.jsonl` (`{ t, kind, text, x?, y? }`; typed text is never written). Recording pauses while a person holds control; it stops itself at 30 minutes or 300 MB, and files older than 7 days go when a new recording starts.

Desktop browsers: the admin allows vendor browsers with `GET/PUT /v1/admin/desktop` `{ "allowed_browsers": ["chrome","edge","brave","firefox"] }` (a subset; default `[]`; Chromium is always allowed; an old `{ browser: "chrome" }` or `{ allow_chrome: true }` reads as `["chrome"]`). Each desktop chooses with `PUT /v1/sandboxes/{id}/desktop-browser` `{ "browser": "chromium"|"chrome"|"edge"|"brave", "firefox": boolean }`, kept in its template env `AGENTRY_DESKTOP_BROWSER` and `AGENTRY_DESKTOP_FIREFOX=1` (also settable in a template's `env`). Each start runs the image's `/etc/agentry/on-start` with `AGENTRY_DESKTOP_BROWSER` (the choice only when allowed, else `chromium`) and `AGENTRY_DESKTOP_FIREFOX`. A vendor browser is installed on that desktop on its first start (Chrome from dl.google.com, amd64; Edge from Microsoft's apt repo, amd64; Brave from Brave's apt repo, amd64 and arm64; about a minute each; the vendors' terms apply; log `/tmp/agentry-desktop.log`) and run with its own profile; if that fails it falls back to Chromium. All four are Chromium-based, so the bot's browser tools attach over DevTools 9222. Firefox (Debian's `firefox-esr`) is an extra app for the person and the desktop tools, not the bot's browser. The image itself contains none of them.
