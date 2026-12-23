# Agentry Sandbox

Hardened Docker sandboxes on demand for Agentry agents. Each sandbox is one container running E2B's open-source `envd` (processes, terminals, files), reached only through this service's authenticated relay. The Agentry API uses it as its `sandbox` environment provider; with Agentry, browsers never talk to it. It also has a page of its own.

**New here?** Read [`docs/overview.md`](docs/overview.md): what the service is, how envd and the DeepSeek Harness helper fit in, places and drivers, and how the Agentry API uses it.

## Run it on its own

One command, with no Agentry, no Postgres and no settings. It needs Node 24 and pnpm 11, and Docker for real sandboxes.

```sh
pnpm install
pnpm standalone            # prints the address of the page, with your key in it
```

The first start makes `~/.agentry-sandbox` (`AGENTRY_SANDBOX_DATA_DIR` changes it) with `keys.json`, the database `sandbox.db` (SQLite), snapshots, and the folders of sandboxes without a container. `key` in `keys.json` is for programs, `admin_key` opens everything on the page. Every sandbox made with `key` is yours, so no `X-Agentry-Owner` header is needed.

```sh
KEY=$(node -p "require(process.env.HOME + '/.agentry-sandbox/keys.json').key")
curl -X POST http://127.0.0.1:3090/v1/sandboxes -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"name":"first"}'
claude mcp add --transport http sandbox http://127.0.0.1:3090/mcp --header "Authorization: Bearer $KEY"
```

There are two images to choose from: the standard one (default) and the desktop (`ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1`, which includes a browser). An image is only downloaded when a sandbox first uses it. DeepSeek Harness's helper is left out here; set `AGENTRY_SANDBOX_DSH_RUNTIME_IMAGE` if the Agentry API is to use this service.

### The page

Open the printed address once; the browser then stays signed in for 7 days. The page makes, starts, stops and deletes sandboxes, and has a terminal and the files of each. A desktop also shows its screen live: you watch until you press **Take control**.

The key you sign in with decides what you see. The printed address uses the admin key, so it opens everything.

| | Access key | Admin key |
| --- | --- | --- |
| Your own sandboxes, their snapshots and network logs, your usage | yes | yes |
| Overview, everybody's sandboxes and snapshots, places, access keys, limits | no | yes |

The service checks this too, not only the page.

With Agentry, sign in with an access key, or with an admin key to manage the service. An admin key opens no sandboxes there by itself: name your own user in `AGENTRY_SANDBOX_ADMIN_OWNER` to also see your screens, terminals and files. Those of others stay closed. A key of the Agentry API itself does not work there.

### Without a container

`"place": "this-computer"` runs the sandbox directly on this computer. **It is not isolated:** its commands can do whatever you can. Use it for your own work, not for code you do not trust.

- It works in a new folder, or in one of yours with `"workspace_path": "/home/you/project"`. Deleting the sandbox deletes the new folder, and never one of yours.
- Commands do not see the keys of this service. Stop, and stopping the service, end what they started, unless a program moved itself to a session of its own.
- Files, commands, input and port preview work. Terminals, watching folders, packages, network and resource limits do not.
- Linux and macOS (tried on Linux only). On Windows use Docker.
- It is on for `pnpm standalone` and off otherwise (`AGENTRY_SANDBOX_THIS_COMPUTER=on`). When it is on, everyone with a key of the service can run commands as the user the service runs as.

## Setup (development, or with Agentry)

1. Node 24 + pnpm 11 (`export PATH=$HOME/.nvm/versions/node/v24.19.0/bin:$PATH`), Docker running.
2. `pnpm install`
3. `pnpm images:build` — builds `ghcr.io/fakhrulfaiz/agentry-envd:envd-v0.6.13` (envd from the pinned upstream commit), `ghcr.io/fakhrulfaiz/agentry-dsh-runtime:0.3.0-rc.4` (DeepSeek Harness's remote helper and Node, injected into every sandbox at `/opt/agentry/dsh`), `ghcr.io/fakhrulfaiz/agentry-sandbox:1` (default image), `ghcr.io/fakhrulfaiz/agentry-sandbox-browser:1` (Chromium and Playwright MCP), `ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1` (the standard image plus Chromium, Playwright MCP and a virtual screen: Xvnc `:99` at 1280x800, openbox, a taskbar, a persistent Chromium or, when chosen and allowed, Chrome, Edge or Brave installed on the desktop at first start (Firefox as an extra app), `GET /screen.png`, `/screen.json`, `/stream.mjpg`, `/control` and `/input` on port 6081, and VNC over WebSocket on 6080) and `ghcr.io/fakhrulfaiz/agentry-network:1` (both network helpers: the firewall rules, and the egress proxy for "only these sites"). The same images are published (linux/amd64 and linux/arm64) to GHCR by `.github/workflows/images.yml` on every push to `main`; remote Docker places pull them from there, so a remote host needs no local build.
4. A Postgres database: `createdb agentry_sandbox` (migrations run at startup).
5. Environment:

   | Variable | Default | |
   |---|---|---|
   | `AGENTRY_SANDBOX_DATABASE_URL` | — | required; `postgres://...`, or `sqlite:<file>` for one person on one computer |
   | `AGENTRY_SANDBOX_ADMIN_OWNER` | the default owner | the user whose own sandboxes the page also opens for the admin key |
   | `AGENTRY_SANDBOX_DEFAULT_OWNER` | — | whose sandboxes a request without `X-Agentry-Owner` is about, also on `/mcp`; unset: the header is required. Leave it unset with Agentry |
   | `AGENTRY_SANDBOX_THIS_COMPUTER` | `off` | `on` offers sandboxes without a container (see above) |
   | `AGENTRY_SANDBOX_DATA_DIR` | `~/.agentry-sandbox` | where those keep their folders |
   | `AGENTRY_SANDBOX_API_KEYS` | — | required; comma-separated `sha256:<hex>` (`pnpm exec tsx scripts/hash-key.ts <key>`) |
   | `AGENTRY_SANDBOX_SECRET` | — | required, ≥ 32 bytes; **keep it stable** (each sandbox's envd token is derived from it) |
   | `AGENTRY_SANDBOX_HOST` / `_PORT` | `127.0.0.1` / `3090` | |
   | `AGENTRY_SANDBOX_ENVD_REACH` | `loopback` | `loopback` (Docker Desktop) or `ip` (native Docker on the same host) |
   | `AGENTRY_SANDBOX_RUNTIME` | `runc` | `runsc` for gVisor |
   | `AGENTRY_SANDBOX_EGRESS` | `on` | the network guard |
   | `AGENTRY_SANDBOX_IDLE_MINUTES` | `30` | idle sandboxes are stopped (not deleted) |
   | `AGENTRY_SANDBOX_PAUSE_MINUTES` | `5` | a running sandbox idle this long is frozen in place (`docker pause`, memory kept; Docker places); any use thaws it; `0` turns it off |
   | `AGENTRY_SANDBOX_WARM_POOL` | empty | `image=count`, comma separated: ready-made sandboxes kept for the default place so a matching create claims one instead of building (empty: off) |
   | `AGENTRY_SANDBOX_CPUS` / `_MEMORY_MB` / `_PIDS` | `2` / `4096` / `4096` | per-sandbox limits |
   | `AGENTRY_SANDBOX_DEFAULT_IMAGE` / `_ENVD_IMAGE` | `ghcr.io/fakhrulfaiz/agentry-sandbox:1` / `ghcr.io/fakhrulfaiz/agentry-envd:envd-v0.6.13` | |
   | `AGENTRY_SANDBOX_DSH_RUNTIME_IMAGE` | `ghcr.io/fakhrulfaiz/agentry-dsh-runtime:0.3.0-rc.4` | DSH remote helper injected into each sandbox; `none` disables (the Agentry API's tools then cannot run there) |

   **Template cache** (Docker and Docker-over-SSH places): the first create from a template makes the `agent` user, installs the template's packages and copies the DSH runtime, then saves that base as the image `agentry-template-cache:<key>` before running the template's files and setup commands. Later creates with the same base image, packages and runtime start from it and only run files and setup commands. The key is the sha256 of the resolved base image id, the sorted packages, the runtime ref and a bootstrap version, so changing any of them is a miss. Nothing secret is saved: the commit happens before files and setup run, template `env` is never written to disk, the workspace is a volume (not part of a commit), the sandbox and owner labels are blanked, and the envd token is derived, not stored. A failed commit is logged and never fails the create. Cache images are removed oldest-used first beyond the maximum; Docker refuses to remove one a container still uses, so it stays.

   | Variable | Default | |
   |---|---|---|
   | `AGENTRY_SANDBOX_TEMPLATE_CACHE` | `on` | `off` disables the cache |
   | `AGENTRY_SANDBOX_TEMPLATE_CACHE_MAX` | `10` | cache images kept per Docker daemon |

   **Create progress:** while a sandbox is `provisioning`, `GET /v1/sandboxes/{id}` and the list carry `progress`: `{ "stage": "starting_machine" | "pulling_image" | "starting" | "preparing" | "installing_packages" | "copying_runtime" | "writing_files" | "running_setup" | "finishing", "step", "steps", "detail", "updated_at" }`. `step`, `steps` and `detail` (the setup command, cut to 120 characters) come with `running_setup` only. It is removed when the sandbox leaves `provisioning`.

   **Limits** (so no caller or agent can run away with resources; going over one answers 429 `quota_exceeded` with the reason):

   | Variable | Default | |
   |---|---|---|
   | `AGENTRY_SANDBOX_MAX_PER_OWNER` | `5` | sandboxes an owner may have (running or stopped) |
   | `AGENTRY_SANDBOX_MAX_RUNNING_PER_OWNER` | `2` | running at once per owner |
   | `AGENTRY_SANDBOX_MAX_TOTAL` | `50` | sandboxes on the whole service |
   | `AGENTRY_SANDBOX_MAX_RUNNING_TOTAL` | `10` | running at once across everyone |
   | `AGENTRY_SANDBOX_MAX_CREATES_PER_HOUR` | `20` | creates plus resets per owner in any hour |
   | `AGENTRY_SANDBOX_MAX_CPUS` / `_MAX_MEMORY_MB` | `4` / `8192` | the most a template may ask for (400 if more) |
   | `AGENTRY_SANDBOX_OWNER_LIMITS` | — | per-owner overrides, JSON: `{"alice":{"maxPerOwner":10,"maxRunningPerOwner":4,"maxCreatesPerHour":50}}` |

   **Admin:** `AGENTRY_SANDBOX_ADMIN_KEYS` (optional, same `sha256:<hex>` format, must differ from the API keys) turns on managing the service: who signs in on the page with it also sees the overview, every user's sandboxes and snapshots, places, access keys and the limits, which can be changed there live. Saved limit overrides are kept in the database (`settings` table) and win over the environment until "Reset to defaults". The API is `/v1/admin/overview`, `/v1/admin/sandboxes[/{id}[/start|stop]]` and `/v1/admin/limits` (GET, PUT `{ overrides }`, DELETE), for an admin key, or a page signed in with one. Without admin keys `/v1/admin/*` answers 404.

6. Run in herdr: `hc run --bg --no-parent --outlive-parent --name agentry-sandbox bash scripts/dev.sh`, then `AGENTRY_SANDBOX_KEY=<key> pnpm exec tsx scripts/smoke.ts`. `scripts/dev.sh` reads `AGENTRY_SANDBOX_KEY`, `AGENTRY_SANDBOX_SECRET` and `AGENTRY_SANDBOX_ADMIN_KEY` from the Agentry API's git-ignored `.env` (`~/code/dsh-agents-api/.env`, or `AGENTRY_ENV_FILE`), hashes the keys and finds the database password from the `agentry-postgres` container.

## Run it from the image

`ghcr.io/fakhrulfaiz/agentry-sandbox-service` is the service (distinct from `agentry-sandbox`, the default sandbox base image). `docker/compose.yaml` runs it with its own Postgres on a Linux host: `cp docker/agentry-sandbox.env.example .env`, set `POSTGRES_PASSWORD`, `AGENTRY_SANDBOX_KEY` and `AGENTRY_SANDBOX_SECRET`, then `docker compose -f docker/compose.yaml up -d`. The container mounts the host's Docker socket (the service drives Docker; the sandboxes never get it) and uses the host network; `docker/README.md` explains both. Releases: a merge to `main` with a new `package.json` version publishes the image and a `v<version>` GitHub Release (notes from the `## <version>` section of `CHANGELOG.md`). The Agentry API and Web composes start it with `COMPOSE_PROFILES=sandbox`.

## Desktops with a chosen browser (standalone)

The service works on its own; nothing here needs the Agentry API. A desktop is a sandbox from the desktop image whose template `env` may carry its browser choice: `AGENTRY_DESKTOP_BROWSER` (`chromium` default, `chrome`, `edge`, `brave`) and `AGENTRY_DESKTOP_FIREFOX=1` (Firefox as an extra app). An admin first allows the vendor browsers: `PUT /v1/admin/desktop` with `{ "allowed_browsers": ["chrome","edge","brave","firefox"] }` (admin key; default none, Chromium is always allowed; a choice that is not allowed starts Chromium).

```sh
curl -X POST $URL/v1/sandboxes -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"name":"desk","template":{"image":"ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1","env":{"DISPLAY":":99","AGENTRY_DESKTOP_BROWSER":"brave"}}}'
# change it later (applies at the next start):
curl -X PUT $URL/v1/sandboxes/$ID/desktop-browser -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"browser":"edge","firefox":true}'
```

Reach it through the port proxy: the screen picture at `$URL/v1/sandboxes/$ID/ports/6081/screen.png` (also `/stream.mjpg`), VNC over WebSocket at `ws://.../v1/sandboxes/$ID/ports/6080/` (point noVNC at it, with the same Bearer key). Each vendor browser is installed on the desktop at its first start (about a minute; log `/tmp/agentry-desktop.log`).

## Snapshots

A snapshot is a saved copy of a sandbox that outlives it and can be restored into the sandbox or used to start a new one. Routes: `POST /v1/sandboxes/{id}/snapshots` (202, poll `GET /v1/snapshots/{id}` until `ready` or `failed`), `GET /v1/snapshots[?sandbox=]`, `DELETE /v1/snapshots/{id}`, `POST /v1/sandboxes/{id}/restore {snapshot}`, and `snapshot` on `POST /v1/sandboxes`. Every id is owner-scoped. `GET /v1/backends` lists each place's `snapshots` levels.

| Setting | Default | |
|---|---|---|
| `AGENTRY_SANDBOX_SNAPSHOT_DIR` | unset | folder on the service host for workspace snapshots; unset: workspace snapshots answer 400 `snapshots_off` (unless the place makes its own) |
| `AGENTRY_SANDBOX_SNAPSHOT_MAX_MB` | `2048` | a workspace snapshot larger than this fails |
| `AGENTRY_SANDBOX_SNAPSHOT_IMPORT_MAX_MB` | `2048` | the largest snapshot archive `POST /v1/snapshots/import` takes (413 beyond; also 413 when it unpacks to over four times this) |
| `AGENTRY_SANDBOX_SNAPSHOT_DAYS` | `30` | the sweep deletes older snapshots; `0` keeps them until deleted |
| `AGENTRY_SANDBOX_MAX_SNAPSHOTS_PER_OWNER` | `10` | saving or ready snapshots per owner (429 beyond) |

Levels: `workspace` (files of the workspace folder), `disk` (whole filesystem), `memory` (disk plus running programs). A `workspace` snapshot is a `tar` of the workspace streamed through envd into the snapshot folder; it works on every place and restores on any place (into a stopped sandbox it starts it for the copy and stops it again). The sandbox keeps running during the copy, so it is taken live; `stop_first` applies only to place-made snapshots. Restoring replaces the workspace's files; creating from one unpacks it over the template's files. `disk` and `memory` snapshots are the place's own and restore only on the place that took them. A request for a level the place lacks answers 400 naming the levels it has. Deleting a sandbox keeps its snapshots. Snapshot data and provider handles never appear in responses. Interrupted saves are marked failed at startup.

What each kind of place does itself (the `workspace` snapshot above works on all of them):

| Place | `disk` | `memory` | Kept |
|---|---|---|---|
| Docker (local, over SSH) | yes: `docker commit` of the container (paused for the commit) plus a copy of the workspace volume | no | on the place's Docker host: volume `agentry-snap-<id>`, image `agentry-snap:<id>`. A disk snapshot restores in place (the container is rebuilt from the image, the workspace volume emptied and refilled) or into a new sandbox on the same place. The Docker places also take a native `workspace` snapshot (a volume copy by a helper container with no network), which restores on that place only. |
| E2B | yes (E2B snapshot) | yes | at E2B, as a template; restoring makes a new E2B sandbox from it and removes the old one (E2B cannot rewind one). **Not confirmed against live E2B:** the snapshot route (`POST /sandboxes/{id}/snapshots`), creating from a snapshot id as `templateID` and deleting with `DELETE /templates/{id}` follow the plan and are tested only against the fake E2B. |
| Daytona | no | no | `workspace` snapshots use the generic path (kept on the service host) |
| Docker Sandboxes, Podman, Kubernetes, Proxmox | no | no | `workspace` snapshots use the generic path (kept on the service host) |
| SSH machine | no | no | `workspace` snapshots use the generic path (kept on the service host); a copy kept on the machine itself is not built |

MCP clients get `sandbox_snapshot`, `sandbox_restore`, `sandbox_list_snapshots` and `sandbox_delete_snapshot`. Not built: audit events and metrics for snapshots (they wait for the audit log and metrics work).

## Security model

- **Container wall:** default seccomp, `CapDrop: ALL` plus a short list (no `NET_RAW`, `NET_ADMIN`, `SYS_ADMIN`), not privileged, no bind mounts, no Docker socket, pids/cpu/memory limits; gVisor with one setting.
- **Inside:** the agent is `agent` (uid 1000) with passwordless sudo — full freedom within its container.
- **Network:** each owner gets a bridge with inter-container traffic off; firewall rules (tagged `agentry-…`, re-checked on every start) let sandboxes reach the internet but not the Docker host, the LAN, private ranges or metadata addresses. A template's `network` is `open` (the above), `off` (no outbound connections) or `sites`: the sandbox may open new connections only to the **egress proxy** (`ghcr.io/fakhrulfaiz/agentry-network:1`, one `agentry-egress` container per Docker host, joined to each owner network that has such a sandbox at `.254`). The proxy handles `CONNECT` (HTTPS, not decrypted) and plain HTTP, allows only the hosts in the template's `allowed_sites` (`github.com`, `*.github.com`, `api.example.com:8443`; at most 200; ports 80 and 443 by default), resolves names itself and refuses any address in a blocked range, so a listed name cannot be pointed at the LAN. The sandbox gets `HTTP_PROXY`/`HTTPS_PROXY` (both cases) and `NO_PROXY=localhost,127.0.0.1` in every process, and the desktop browsers are started with the proxy; a program that ignores the variables simply cannot connect. The service talks to the proxy only through the Docker API (a list is a small file put into the container; the log is read from its output), so remote Docker places work the same and nothing is published. `GET /v1/sandboxes/{id}/network-log` returns what it reached (host, port, allowed, byte counts; no paths or bodies; 7 days, 5,000 per sandbox; open sandboxes are not logged). Change a sandbox's own policy at any time with `PUT /v1/sandboxes/{id}/network` `{ "network": "open"|"sites"|"off", "allowed_sites": ["github.com"] }`: a running sandbox takes it immediately, a stopped one at its next start. DNS lookups made by programs that ignore the proxy still go to Docker's resolver. E2B places offer only `open` and `off`.
- **Isolation:** a template's `isolation` is `standard` (runc) or `strong` (gVisor, `runsc`; not with GPUs). A place's probe reports whether `runsc` is installed, `GET /v1/backends` lists `strong` under `capabilities.isolation` only then, and a strong create elsewhere fails at once. `AGENTRY_SANDBOX_RUNTIME` stays the default for templates that do not say. Installing gVisor is the admin's job, on each Docker host: install `runsc` from gVisor's release page, run `sudo runsc install` (adds the runtime to `/etc/docker/daemon.json`) and `sudo systemctl restart docker`; confirm with `docker info --format '{{json .Runtimes}}'`. E2B places do not offer it.
- **envd:** its port is published on `127.0.0.1` only (or reached on the container IP); every call needs the per-sandbox token `HMAC-SHA256(secret, sandboxId)`, which only this service knows and never stores.
- **API:** bearer keys (stored as SHA-256 hashes), `X-Agentry-Owner` on every call, owner-scoped records; another owner's id is a 404.

## SSH machine places

A place of kind "Machine over SSH" (added on the page under **Places**, like a Docker-over-SSH place: address, private key, test, confirm the host key) runs sandboxes directly on a Linux machine, with no container. There is no isolation between sandboxes and the agent has the SSH user's sudo, so use it only for a machine you are happy to give agents.

- **Requirements:** Linux x86_64 or aarch64 with glibc, an SSH user with passwordless sudo (and no `requiretty` for that user), and `iptables` (and `ip6tables` when the machine has IPv6).
- **What Agentry writes:** `~/.agentry/bin` (the envd binary), `~/.agentry/sandboxes/<id>/` (its metadata, pid and log), the sandbox's workspace path (default `/workspace`, created and owned by the SSH user), `/opt/agentry/dsh` (the DSH runtime, shared by the machine's sandboxes, the previous one kept as `dsh.prev`), and per-sandbox firewall rules tagged `agentry-<id>`.
- **Who can reach envd:** the rules drop envd's port on every interface but loopback and reject loopback connections from every user but the SSH user (iptables `owner` match), so other local users cannot reach envd before it is initialised. The window before the first `/init` is what these rules cover. Once `/init` has set a token (verified on envd envd-v0.6.13, 2026-11-25), an unauthenticated `/init` is rejected with 401, and so are requests with another token.
- **Workspaces:** a sandbox's workspace must not exist yet; create refuses an existing directory, so a data volume or home directory can never be adopted or deleted. The driver creates it, owned by the SSH user, with a `.agentry-sandbox` marker holding the sandbox id. Delete removes the workspace only when it is named `sandbox-...` and its marker holds that sandbox's id; any other workspace is left in place (a warning is logged). Files that agents create elsewhere stay where they are.
- **Stop** ends envd and its whole session (setsid; everything the agent started under it) and then removes its firewall rules; if something survives SIGKILL the stop fails and the rules stay. Files and the workspace stay. A process that calls `setsid` (or `systemd-run`, a double fork into a new session) itself escapes the session and survives stop, so GPUs are not guaranteed to be free after a stop on this kind. **Delete** also removes the sandbox's `~/.agentry/sandboxes/<id>/` directory and, per the rule above, its workspace; the binary in `~/.agentry/bin` is kept.
- A place of this kind cannot reset a sandbox. GPUs are shared (`CUDA_VISIBLE_DEVICES` narrows what a sandbox sees).
- **Real-machine check (not covered by the tests):** sudo relaying signals, `use_pty`/`requiretty` in sudoers, `pkill`/`pgrep` availability, `ss` output and iptables-nft behaviour.

## E2B places

A place of kind "E2B (hosted)" runs sandboxes on [E2B](https://e2b.dev)'s hosted sandboxes instead of a machine you run. Add it under **Places** with an E2B API key and a template (an E2B template id or name, default `base`; E2B uses templates, so a sandbox template's `image` is refused). The key is stored encrypted and never returned.

- **Pause, not kill:** sandboxes are created with auto-pause. When E2B's timeout (`timeout_s`, default 3600) runs out the sandbox is paused with its files and memory kept, and the next request resumes it. While a sandbox is in use the service keeps pushing the timeout out. Stop pauses, start resumes, delete kills.
- **Reach:** envd is reached through E2B's shared sandbox host (`https://sandbox.e2b.app`) with the sandbox id and E2B's per-sandbox access token as headers. The token is kept sealed apart from the sandbox record and is never returned to a client.
- **Reset deletes all files:** E2B cannot keep a workspace across a reset (the sandbox is killed and a new one made), so a reset that asks to keep files answers 400 `invalid_request`; reset with `keep_workspace: false`. The place's `capabilities.keepFilesOnReset` is `false`.
- **Status is cached 15 s:** a relayed request does not ask E2B for the sandbox's state each time, so a sandbox E2B paused on its own is noticed up to 15 s late (the next call then resumes it). A 429, outage or timeout from E2B while starting answers 503 `place_unavailable` and leaves the sandbox as it was (not failed).
- **Changing the address:** an admin save that changes `api_url` or `sandbox_host` must send the API key again.
- **Limits are E2B's:** for example 10 running sandboxes on the Hobby plan; set the place's "most sandboxes running at once" to mirror them. A 429 from E2B surfaces as an error with its `Retry-After`; nothing retries in a loop.
- **Not available:** GPUs and CPU/memory settings (they come from the E2B template), and no host key to confirm. The shared setup copies DSH's runtime through envd, so the template must be Debian-like with glibc on amd64 (E2B's default is).
- `config`: `template`, optional `timeout_s`, `api_url`, `sandbox_host`; secret `api_key`.

## Daytona places

A place of kind "Daytona" runs sandboxes on [Daytona](https://www.daytona.io)'s hosted sandboxes. Add it under **Places** with a Daytona API key; everything else is optional. The key is stored encrypted and never returned. **Tested against a stand-in for Daytona only, not yet with a real account:** run `AGENTRY_SANDBOX_TEST_DAYTONA_KEY=... pnpm vitest run tests/daytona.live.spec.ts` once with yours (it makes one sandbox and deletes it).

- **Image or snapshot:** a sandbox starts from `image` (default: this service's usual image), or from `snapshot`, a Daytona snapshot you prepared. Daytona must be able to download the image, so a private or local one does not work. A template's own `image` wins over both. With a snapshot, CPUs and memory come from it.
- **envd:** Daytona does not have it, so the service uploads it and starts it as root. The image must run as root or have `sudo` without a password, on amd64.
- **Stop keeps files, not memory:** Daytona stops a sandbox after `idle_minutes` (default 60) without use, also when this service is off. While one is in use or set to keep running, the service tells Daytona so.
- **Reach:** envd is reached at the sandbox's own preview address with its preview token, which is kept sealed and never returned. Other ports go through envd, so nothing is made public.
- **Reset deletes all files**, as at E2B: reset with `keep_workspace: false`. Changing `api_url` needs the API key again. Network modes are `open` and `off`. No GPUs.
- `config`: optional `image`, `snapshot`, `target` (region), `disk_gb`, `idle_minutes`, `api_url`; secret `api_key`.

## Docker Sandboxes places

A place of kind "Docker Sandboxes" runs each sandbox in one of Docker's small virtual machines, through [Docker's Sandboxes API](https://docs.docker.com/sandboxes-api/authentication/), which Docker calls experimental. **Tested against a stand-in only, not yet with a real account:** run `AGENTRY_SANDBOX_TEST_DOCKER_USER=... AGENTRY_SANDBOX_TEST_DOCKER_TOKEN=... pnpm vitest run tests/docker-sbx.live.spec.ts` once with yours.

- **Sign in on the page:** your Docker user name and an [access token](https://app.docker.com/settings/personal-access-tokens). Nobody has to run `docker login`.
- **In Docker's cloud** (`mode: cloud`): nothing to install. The token must be allowed Cloud Sandboxes. Docker bills it to that account.
- **On this machine** (`mode: local`): install [`sbx`](https://docs.docker.com/sandboxes-cli/install/) 0.56 or newer. On Linux the user of the service needs `/dev/kvm` (group `kvm`). Turn its API on once: `sbx settings set platform.allowExperimentalFeatures true`, `sbx settings set feature.runtime-backend true`, `sbx daemon restart`.
- Stop keeps files, not running programs. No GPUs.
- `config`: `mode`, optional `docker_username`, `kit`, `timeout_minutes` (cloud); secret `docker_pat`.

## Podman places

A place of kind "Podman on this machine" uses the Podman of the system (rootful), because the rules that keep sandboxes away from your computer and network need root.

1. `sudo systemctl enable --now podman.socket`
2. Let the service use the socket `/run/podman/podman.sock` (it belongs to root; who may use it is as good as root).
3. **Places**, **Add a place**, **Podman on this machine**.

It works like Docker, with three differences: no "only these sites", no gVisor or GPUs, and sandboxes of the same owner can reach each other. The images `agentry-envd` and `agentry-network` must be downloadable or already there. Podman on another machine (over SSH) is not supported yet. `config`: optional `socket`.

## Kubernetes places

A place of kind "Kubernetes" makes one pod and one volume for each sandbox. The cluster is yours; the service brings none.

1. `kubectl apply -f docs/kubernetes-access.yaml` makes the namespace `agentry-sandboxes` and an account that may work only there.
2. Make a kubeconfig for that account:

   ```sh
   ns=agentry-sandboxes
   token=$(kubectl -n $ns get secret agentry-sandbox-token -o jsonpath='{.data.token}' | base64 -d)
   kubectl config view --minify --flatten -o json \
     | jq --arg t "$token" '.users[0].user = {token: $t}' > agentry-kubeconfig.json
   ```
3. **Places**, **Add a place**, **Kubernetes**: paste that file. When the service itself runs in the cluster with this account, leave it empty.

- **The network plugin must enforce network policies** (Calico and Cilium do, some small clusters do not). Without that, sandboxes can reach your cluster and network.
- **Stop deletes the pod and keeps the workspace volume.** What was installed elsewhere goes; the template's packages and setup commands run again at the next start.
- A pod reserves its CPUs and memory on the cluster, so a sandbox that finds no room does not start.
- Nothing is published: the service reaches a sandbox through the cluster's API. A kubeconfig that starts a program to sign in (as those of some clouds do) is refused; use the account above.
- Kubernetes itself needs no KVM. For stronger isolation name a `runtime_class` your cluster has, such as gVisor or Kata (Kata needs KVM on the nodes).
- Network modes `open` and `off`. No GPUs. `config`: optional `namespace`, `storage_class`, `storage_gb`, `runtime_class`; secret `kubeconfig`.

## Proxmox places

A place of kind "Proxmox" makes a virtual machine of its own for each sandbox, cloned from a template. **Tested against a stand-in only**, which checks requests against Proxmox's published API; try it on yours before you rely on it.

1. **Template** (Debian or Ubuntu, amd64), on the Proxmox host:

   ```sh
   wget https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-generic-amd64.qcow2
   virt-customize -a debian-12-generic-amd64.qcow2 --install qemu-guest-agent,iptables,git,sudo --truncate /etc/machine-id
   qm create 9000 --name agentry-template --cores 2 --memory 2048 --net0 virtio,bridge=vmbr0 --agent 1 --scsihw virtio-scsi-pci --serial0 socket --vga serial0
   qm set 9000 --scsi0 local-lvm:0,import-from=$PWD/debian-12-generic-amd64.qcow2 --ide2 local-lvm:cloudinit --boot order=scsi0
   qm resize 9000 scsi0 20G && qm template 9000
   ```
2. **Firewall:** turn it on under **Datacenter**, **Firewall**, **Options**. First add a rule that lets you in, or you lock yourself out. No sandbox is made without it: it keeps sandboxes away from your network.
3. **Token:** make a user and an API token for this only, with the privileges `VM.Audit VM.Clone VM.Allocate VM.PowerMgmt VM.Config.CPU VM.Config.Memory VM.Config.Network VM.Config.Options VM.Config.Cloudinit VM.GuestAgent.Audit VM.GuestAgent.FileRead` on a pool that holds the template, `Datastore.AllocateSpace` on the storage, `SDN.Use` on the bridge, and `Sys.Audit` on `/` (to see that the firewall is on).
4. **Places**, **Add a place**, **Proxmox**. Test it, compare the certificate's fingerprint with the one Proxmox shows for the node, and save.

The service must reach the machines' addresses on port 22; they get them by DHCP. Each has an SSH key of its own, and the service reads its host key through the guest agent, so it never trusts an unknown machine. Stop shuts the machine down and keeps its disk. Network modes `open` and `off`. No GPUs. Containers of Proxmox (LXC) are not used: its API cannot run programs in them. `config`: `url`, `node`, `template`, optional `storage`, `pool`; secret `token`.

## A machine at AWS, or at any other provider

Every Linux machine that you can reach over SSH can be a place: AWS EC2, Google Cloud, Azure, Hetzner, or a computer at home.

1. Make the machine (for EC2: Ubuntu, amd64, at least 30 GB of disk) with an SSH key made only for this. Let its firewall (EC2: the *security group*) accept port 22 from this service's address only, and nothing else.
2. Install Docker on it and let the user use it: `sudo usermod -aG docker ubuntu`.
3. On the page, **Places**, **Add a place**, **Docker over SSH**: the address `ssh://ubuntu@<address>:22` and the private key. Press **Test the connection**, compare the host key with what the machine shows for `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`, and save.

Do not give the machine an IAM role: sandboxes in Docker cannot ask for its keys, but an agent on a **Machine over SSH** might.

### Let it start and stop by itself (AWS)

Choose **Is at AWS: turn it on and off as needed** in the same form, with the region, the instance ID and an access key. The machine then starts when a sandbox on it is started or deleted (some minutes), and stops when none has run for 15 minutes or what you choose. While it is off the place shows **Asleep** and you pay only for its disk. Listing sandboxes never starts it. It needs no Elastic IP. **Tested against a stand-in only.**

The access key belongs to an IAM user with this policy, after you gave the machine the tag `agentry-sandbox` = `yes`:

```json
{ "Version": "2012-10-17", "Statement": [
  { "Effect": "Allow", "Action": "ec2:DescribeInstances", "Resource": "*" },
  { "Effect": "Allow", "Action": ["ec2:StartInstances", "ec2:StopInstances"], "Resource": "arn:aws:ec2:*:*:instance/*",
    "Condition": { "StringEquals": { "aws:ResourceTag/agentry-sandbox": "yes" } } } ] }
```

Use the machine for this service only: it is stopped when no sandbox runs, whatever else runs on it. At other providers, and without this choice, the service does not start or stop the machine: it costs money until you stop it there, and its address must stay the same. While it is off, its sandboxes show **Can't be reached** and nothing is lost.

## Third-party

`envd` and its API spec (`third_party/envd/`) come from [e2b-dev/runtime](https://github.com/e2b-dev/runtime) under the Apache License 2.0, unmodified; see `third_party/envd/LICENSE` and `NOTICE.md`.
