# Settings

Everything is set with environment variables. `pnpm standalone` needs none: it makes its own keys and database. An admin can also change the limits on the page; what is saved there wins until **Reset to defaults**.

## Needed (unless you use `pnpm standalone`)

| Variable | Default | |
|---|---|---|
| `AGENTRY_SANDBOX_DATABASE_URL` | none | required; `postgres://...`, or `sqlite:<file>` for one person on one computer |
| `AGENTRY_SANDBOX_API_KEYS` | none | required; comma-separated `sha256:<hex>` (`pnpm exec tsx scripts/hash-key.ts <key>`) |
| `AGENTRY_SANDBOX_SECRET` | none | required, ≥ 32 bytes; **keep it stable** (each sandbox's envd token is derived from it) |

Losing or changing `AGENTRY_SANDBOX_SECRET` locks the service out of its running sandboxes and of every stored key.

## People and keys

| Variable | Default | |
|---|---|---|
| `AGENTRY_SANDBOX_DEFAULT_OWNER` | none | whose sandboxes a request without `X-Agentry-Owner` is about, also on `/mcp`; unset: the header is required. Leave it unset with Agentry |
| `AGENTRY_SANDBOX_ADMIN_OWNER` | the default owner | the user whose own sandboxes the page also opens for the admin key |
| `AGENTRY_SANDBOX_ADMIN_KEYS` | none | who may manage the service; the same format as the API keys, and not one of them. Without it the admin views and `/v1/admin/*` do not exist |

## The service

| Variable | Default | |
|---|---|---|
| `AGENTRY_SANDBOX_HOST` / `_PORT` | `127.0.0.1` / `3090` | |
| `AGENTRY_SANDBOX_PUBLIC_URL` | the address the agent used | where people open the page, such as `https://sandbox.example.com`; used for the links that agents get |
| `AGENTRY_SANDBOX_ENVD_REACH` | `loopback` | `loopback` (Docker Desktop) or `ip` (native Docker on the same host) |
| `AGENTRY_SANDBOX_DATA_DIR` | `~/.agentry-sandbox` | where `pnpm standalone` keeps everything, and where sandboxes without a container have their folders |
| `AGENTRY_SANDBOX_THIS_COMPUTER` | `off` | `on` offers sandboxes without a container ([not isolated](using.md#without-a-container)) |

## Sandboxes

| Variable | Default | |
|---|---|---|
| `AGENTRY_SANDBOX_IDLE_MINUTES` | `30` | idle sandboxes are stopped (not deleted) |
| `AGENTRY_SANDBOX_DELETE_STOPPED_DAYS` | `0` | a stopped sandbox that was not used for this many days is deleted, with its files; its snapshots are not (they still end with [their own days](snapshots.md)); `0` never. Stopping one yourself counts as a use. One with **Keep running** on, or with an open connection, stays |
| `AGENTRY_SANDBOX_PAUSE_MINUTES` | `5` | a running sandbox idle this long is frozen in place (`docker pause`, memory kept; Docker places); any use thaws it; `0` turns it off |
| `AGENTRY_SANDBOX_CPUS` / `_MEMORY_MB` / `_PIDS` | `2` / `4096` / `4096` | per-sandbox limits |
| `AGENTRY_SANDBOX_WARM_POOL` | empty | `image=count`, comma separated: ready-made sandboxes kept for the default place so a matching create claims one instead of building (empty: off) |
| `AGENTRY_SANDBOX_RUNTIME` | `runc` | `runsc` makes gVisor the default for all sandboxes |
| `AGENTRY_SANDBOX_EGRESS` | `on` | the firewall rules of [the network](security.md#the-network) |
| `AGENTRY_SANDBOX_DEFAULT_IMAGE` / `_ENVD_IMAGE` | `ghcr.io/fakhrulfaiz/agentry-sandbox:1` / `ghcr.io/fakhrulfaiz/agentry-envd:envd-v0.6.13` | |
| `AGENTRY_SANDBOX_DSH_RUNTIME_IMAGE` | `ghcr.io/fakhrulfaiz/agentry-dsh-runtime:0.3.0-rc.4` | [the helper](how-it-works.md#the-deepseek-harness-helper) for Agentry; `none` leaves it out, as `pnpm standalone` does. `docker/standalone.yaml` has it on |
| `AGENTRY_SANDBOX_HOSTED_ONLY` | `off` | `on`: only for [E2B](places.md#e2b) and [Daytona](places.md#daytona); no Docker is used |
| `AGENTRY_SANDBOX_VM_IMAGE` | `ghcr.io/fakhrulfaiz/agentry-vm:1` | runs [full virtual machines](using.md#a-full-virtual-machine) |
| `AGENTRY_SANDBOX_VM_DISK_GB` | `20` | the most that the system and the workspace of such a machine may each take; only what is written takes space |
| `AGENTRY_SANDBOX_START_TIMEOUT_MS` | `60000` | how long a sandbox may take to answer after its start |
| `AGENTRY_SANDBOX_TEMPLATE_CACHE` | `on` | `off` disables the cache |
| `AGENTRY_SANDBOX_TEMPLATE_CACHE_MAX` | `10` | cache images kept per Docker daemon |

The template cache saves the result of installing a template's packages as an image, so the next sandbox from it starts faster. Files, `env` and setup commands are not in it.

## Limits

Going over one answers 429 `quota_exceeded` with the reason, or 400 for the CPUs and memory a template may ask for.

| Variable | Default | |
|---|---|---|
| `AGENTRY_SANDBOX_MAX_PER_OWNER` | `20` | sandboxes an owner may have (running or stopped; a stopped one only takes disk space) |
| `AGENTRY_SANDBOX_MAX_RUNNING_PER_OWNER` | `2` | running at once per owner |
| `AGENTRY_SANDBOX_MAX_TOTAL` | `50` | sandboxes on the whole service |
| `AGENTRY_SANDBOX_MAX_RUNNING_TOTAL` | `10` | running at once across everyone |
| `AGENTRY_SANDBOX_MAX_CREATES_PER_HOUR` | `20` | creates plus resets per owner in any hour |
| `AGENTRY_SANDBOX_MAX_CPUS` / `_MAX_MEMORY_MB` | `4` / `8192` | the most a template may ask for (400 if more) |
| `AGENTRY_SANDBOX_OWNER_LIMITS` | none | per-owner overrides, JSON: `{"alice":{"maxPerOwner":10,"maxRunningPerOwner":4,"maxCreatesPerHour":50}}` |

Snapshots have [their own settings](snapshots.md#settings).
