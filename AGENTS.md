# Agentry Sandbox — agent guide

`CLAUDE.md` is a symlink to this file; edit `AGENTS.md`.

## What this is

A standalone service that creates hardened Docker sandboxes on demand. Every sandbox runs E2B's open-source `envd` (Apache-2.0, pinned, unmodified), and callers reach it only through this service's authenticated relay. Every sandbox also gets DeepSeek Harness's remote helper and Node at `/opt/agentry/dsh` (image `agentry/dsh-runtime:<dsh version>`, installed unmodified from npm, injected like envd; `manifest.json` lists paths and digests), which the Agentry API's `@agentry/api/sandbox-runtime` drives over envd. The Agentry API (`~/code/dsh-agents-api`) uses it as its `sandbox` environment provider; the web app never talks to it directly.

`README.md` and `docs/` are for people who use the service: plain words, no history, one page per topic. Designs go in `docs/superpowers/specs/`. Change the page of a topic together with its behaviour, and say in `docs/places.md` what a kind of place was tested on.

Design: `~/code/agentry-web/docs/superpowers/specs/2026-11-25-agentry-sandbox-design.md`. Plan 1: `~/code/agentry-web/docs/superpowers/plans/2026-11-25-agentry-sandbox-service.md`.

## Rules

- Current state (0.9.0): the `images/dsh-runtime` helper image is `ghcr.io/fakhrulfaiz/agentry-dsh-runtime:0.4.0-rc.1` and must be published before an Agentry API that pins that DSH version is deployed (the API refuses helpers it does not know; its `WORKING_HELPER_VERSIONS` lists the older ones that still work). `images/network` (`proxy.ts`, `policy.ts`) is the per-Docker-host allow-list proxy a template uses for "only listed sites"; `AGENTRY_SANDBOX_EGRESS` (default `on`) is the separate network guard. A stopped sandbox starts again on the next envd call, so Stop holds only once no session is open.
- Never add `Co-Authored-By` or any AI attribution to commits or PRs. Commit as `fakhrulfaiz <fakhrulfaiz2003@gmail.com>`.
- Full virtual machines (`isolation: vm`): `src/places/drivers/docker-vm.ts` and `images/vm`. `docker exec` reaches the container around the machine, not the machine: go through envd. The machine keeps 10.0.2.0/24 for itself.
- Keep `images/dsh-runtime`'s `DSH_VERSION` equal to the Agentry API's DSH pin (`dsh.pin`), and the default image tag in `src/config.ts` with it.
- Never modify the DeepSeek Harness repo. Never fork `envd`: pin it, and if it must change, keep a small patch applied at build time.
- Never publish envd's port 49983 on a non-loopback address. Every envd call carries `X-Access-Token` = `hex(HMAC-SHA256(secret, sandboxId))`; the token is never stored.
- Containers are hardened: default seccomp, `CapDrop: ALL` + a short `CapAdd` list, not privileged, no bind mounts, no Docker socket, pids/cpu/memory limits. Optional gVisor through `AGENTRY_SANDBOX_RUNTIME=runsc`.
- Network: per-owner bridge with inter-container traffic off; egress to the internet only (host, LAN, private ranges, metadata blocked).
- Every record and container is owner-scoped; another owner's id answers 404.
- Exact dependency versions; update `CHANGELOG.md` with every behaviour change.

- Two stores, one contract (`tests/store-contract.ts`): Postgres for Agentry and servers, SQLite for standalone. A new kind of record goes into both, and into the memory store.
- `src/envd/local-server.ts` speaks envd's protocol for the `this-computer` place, which has no isolation and must stay off unless it is turned on. It listens on 127.0.0.1 only, wants its token from the first request, and never passes the service's own variables to a command.

- `link/` is Agentry Link, the Windows app that streams ticked windows (`docs/computers.md`; service side `src/computers.ts`, words on the wire in `docs/superpowers/plans/2026-12-24-agentry-link-stage1.md`). `link/acting.mjs` does what an agent asks, through the CUA driver (`link/scripts/driver.mjs` pins it); the tools are in `src/mcp/computer.ts`. Only the app ticks windows, and it checks each request itself; nothing is ticked after a start, and the service never stores video or titles. Test it with your own window, and do not log the titles of others. While the laptop's screen is off, Windows draws about 4 pictures a second; measure speed only with the screen on. It is released on its own (`link-release.yml`, tag `link-v<version>`, never marked "latest"); self-update (`link/update.mjs`) is on only in a signed, installed copy.
- `link/linux/` is Agentry Link for Linux (terminal, GNOME 45 to 49 only: the driver's GNOME helper refuses 50). It shares the rules with `link/`, so a change to `acting.mjs` or `shares.mjs` is for both: run both tests. Nothing opened by a window is shared by itself there, because GNOME does not say which window opened it. Live video there is `live.mjs` with `capture.py` (the ScreenCast portal and GStreamer, so without the driver's helper): never a private Mutter interface, and never a second question of GNOME without the person. To try it without a Linux desktop: `gnome-shell --headless --wayland --virtual-monitor 1280x800` in a Fedora container without `/run/systemd/seats`.

## Commands

- Prefix shells with `export PATH=$HOME/.nvm/versions/node/v24.19.0/bin:$PATH` (Node 24, pnpm 11).
- `pnpm test` (Vitest; Docker suites skip when Docker is absent) · `pnpm typecheck` · `pnpm gen` (regenerate the envd client) · `pnpm images:build` (all images) · `pnpm dev` · `pnpm standalone` (on its own: SQLite, own keys).
- The page for people: source in `web/` (React, Vite, its own `package.json`), built into `src/page/`, which is in the repository. `cd web && pnpm install --ignore-workspace && pnpm lint && pnpm build`; commit both together and never edit `src/page/` by hand. `pnpm dev` there uses the service at `SANDBOX_URL` (default port 3090). The service reads the built files once, at its start. The page's cookie is in `src/http/session.ts`: writes need the same Origin, and what a sandbox answers must stay inert (`INERT`).
- Run the dev server in herdr, never a pop-up terminal: `hc run --bg --no-parent --outlive-parent --name agentry-sandbox -- pnpm dev`.
- Image pulls and builds use a credential-free Docker config (the Windows credential helper fails in WSL).
- Releases: the service image `ghcr.io/fakhrulfaiz/agentry-sandbox-service` (`Dockerfile`, `docker/`) is published by `publish.yml` on merge to `main`; a release needs a new `package.json` version and a `## <version>` CHANGELOG section. `images.yml` publishes the base images separately. Build locally with a credential-free `DOCKER_CONFIG`.
