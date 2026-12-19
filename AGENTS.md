# Agentry Sandbox — agent guide

`CLAUDE.md` is a symlink to this file; edit `AGENTS.md`.

## What this is

A standalone service that creates hardened Docker sandboxes on demand. Every sandbox runs E2B's open-source `envd` (Apache-2.0, pinned, unmodified), and callers reach it only through this service's authenticated relay. Every sandbox also gets DeepSeek Harness's remote helper and Node at `/opt/agentry/dsh` (image `agentry/dsh-runtime:<dsh version>`, installed unmodified from npm, injected like envd; `manifest.json` lists paths and digests), which the Agentry API's `@agentry/api/sandbox-runtime` drives over envd. The Agentry API (`~/code/dsh-agents-api`) uses it as its `sandbox` environment provider; the web app never talks to it directly.

Design: `~/code/agentry-web/docs/superpowers/specs/2026-11-25-agentry-sandbox-design.md`. Plan 1: `~/code/agentry-web/docs/superpowers/plans/2026-11-25-agentry-sandbox-service.md`.

## Rules

- Current state (0.4.1): the `images/dsh-runtime` helper image is `ghcr.io/fakhrulfaiz/agentry-dsh-runtime:0.3.0-rc.4` and must be published before an Agentry API that pins that DSH version is deployed (the API refuses a helper of another version; old sandboxes must be recreated). `images/egress` (`proxy.ts`, `policy.ts`) is the per-Docker-host allow-list proxy a template uses for "only listed sites"; `AGENTRY_SANDBOX_EGRESS` (default `on`) is the separate network guard. A stopped sandbox starts again on the next envd call, so Stop holds only once no session is open.
- Never add `Co-Authored-By` or any AI attribution to commits or PRs. Commit as `fakhrulfaiz <fakhrulfaiz2003@gmail.com>`.
- Keep `images/dsh-runtime`'s `DSH_VERSION` equal to the Agentry API's DSH pin (`dsh.pin`), and the default image tag in `src/config.ts` with it.
- Never modify the DeepSeek Harness repo. Never fork `envd`: pin it, and if it must change, keep a small patch applied at build time.
- Never publish envd's port 49983 on a non-loopback address. Every envd call carries `X-Access-Token` = `hex(HMAC-SHA256(secret, sandboxId))`; the token is never stored.
- Containers are hardened: default seccomp, `CapDrop: ALL` + a short `CapAdd` list, not privileged, no bind mounts, no Docker socket, pids/cpu/memory limits. Optional gVisor through `AGENTRY_SANDBOX_RUNTIME=runsc`.
- Network: per-owner bridge with inter-container traffic off; egress to the internet only (host, LAN, private ranges, metadata blocked).
- Every record and container is owner-scoped; another owner's id answers 404.
- Exact dependency versions; update `CHANGELOG.md` with every behaviour change.

## Commands

- Prefix shells with `export PATH=$HOME/.nvm/versions/node/v24.19.0/bin:$PATH` (Node 24, pnpm 11).
- `pnpm test` (Vitest; Docker suites skip when Docker is absent) · `pnpm typecheck` · `pnpm gen` (regenerate the envd client) · `pnpm images:build` (envd, DSH runtime, default sandbox and netguard images) · `pnpm dev`.
- Run the dev server in herdr, never a pop-up terminal: `hc run --bg --no-parent --outlive-parent --name agentry-sandbox -- pnpm dev`.
- Image pulls and builds use a credential-free Docker config (the Windows credential helper fails in WSL).
- Releases: the service image `ghcr.io/fakhrulfaiz/agentry-sandbox-service` (`Dockerfile`, `docker/`) is published by `publish.yml` on merge to `main`; a release needs a new `package.json` version and a `## <version>` CHANGELOG section. `images.yml` publishes the base images separately. Build locally with a credential-free `DOCKER_CONFIG`.
