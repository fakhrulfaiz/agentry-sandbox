# Development

You need Node 24, pnpm 11 and Docker.

```sh
pnpm install
pnpm standalone        # its own keys and database; or `pnpm dev` with the settings in docs/settings.md
pnpm typecheck
pnpm test              # tests that need Docker, a key or a cluster skip themselves without it
```

## The page

Its source is `web/` and its built files are `src/page/`, which are in the repository, so running the service needs no build. Commit both together.

```sh
cd web && pnpm install --ignore-workspace
pnpm dev               # uses the service at SANDBOX_URL (default: port 3090)
pnpm lint && pnpm build
```

## Agentry Link

The Windows app of [your own computer](computers.md) is in `link/`, with its own `package.json`. It is Electron, and builds from WSL too:

```sh
cd link && npm ci --ignore-scripts --os=win32 --cpu=x64
npm test
npm run build            # makes dist/win-unpacked, a folder that runs as it is
npm run build:installer  # makes dist/Agentry-Link-Setup-<version>.exe; on Windows, or elsewhere with Wine
```

For Linux, in `link/linux` (Node 24 and Docker):

```sh
npm ci --ignore-scripts && npm test
npm run build            # makes dist/agentry-link-<version>-1.x86_64.rpm
```

Signing and releases: [link/README.md](../link/README.md#signing-and-releases).

## The code

| | |
|---|---|
| `src/sandboxes.ts` | What the service does: create, start, stop, sleep, limits, snapshots |
| `src/http/` | Routes, sign-in, the relay to a sandbox |
| `src/places/drivers/` | One file for each kind of place. They implement `Driver` in `src/places/driver.ts` |
| `src/places/bootstrap.ts` | The setup inside a sandbox, the same for every place |
| `src/store/` | Postgres, SQLite and memory, with one set of tests |
| `src/envd/` | Talking to envd, and the small server for sandboxes without a container |
| `images/` | The images: standard, browser, desktop, envd, network, virtual machines, DeepSeek Harness's helper |
| `src/computers.ts` | Connected computers: codes, keys, and passing their video on |
| `web/` | The page |
| `link/` | Agentry Link, the Windows app; `link/linux/` is the one for Linux |

## Images

`pnpm images:build` builds all of them. A merge to `main` publishes them for amd64 and arm64 (`images/vm` only for amd64).

| Image (`ghcr.io/fakhrulfaiz/...`) | |
|---|---|
| `agentry-sandbox:1` | The default for sandboxes |
| `agentry-sandbox-browser:1`, `agentry-sandbox-desktop:1` | With Chromium; with a [screen](desktops.md) |
| `agentry-envd`, `agentry-dsh-runtime` | Put into every sandbox: [envd and the helper](how-it-works.md) |
| `agentry-network:1` | Sets the firewall rules, and is the proxy for `sites` |
| `agentry-sandbox-service` | The service itself |

In WSL, use a Docker configuration without credentials for pulling and building (`DOCKER_CONFIG`), as the Windows credential helper fails there.

## Tests on real places

They skip themselves without these. Each makes one sandbox and deletes it.

| File | Variables |
|---|---|
| `tests/kubernetes.live.spec.ts` | `AGENTRY_SANDBOX_TEST_KUBECONFIG` (uses the namespace `agentry-test`) |
| `tests/podman.live.spec.ts` | `AGENTRY_SANDBOX_TEST_PODMAN` (see the top of the file) |
| `tests/docker-sbx.live.spec.ts` | `AGENTRY_SANDBOX_TEST_DOCKER_USER`, `AGENTRY_SANDBOX_TEST_DOCKER_TOKEN` |
| `tests/daytona.live.spec.ts` | `AGENTRY_SANDBOX_TEST_DAYTONA_KEY` |
| `tests/e2b.live.spec.ts` | see the top of the file |
| `tests/store-postgres.spec.ts` | `AGENTRY_SANDBOX_TEST_DATABASE_URL` (an empty database) |

## Releases

A merge to `main` with a new version in `package.json` and a section for it in `CHANGELOG.md` publishes the image of the service and a GitHub release.

## How well do agents use a desktop?

`scripts/desktop-score.mjs` gives an agent small jobs and checks each result with a program: twelve easy ones (write and save a note, rename a file, cancel an order on a page that tries to trick it) and eight harder ones (long lists, windows that come up meanwhile, a form that sends you back, a list that changes its order). It closes the apps of that desktop, so make one for it.

```sh
node scripts/desktop-score.mjs <container> --try      # the known solutions: tests the desktop and the checks, no model
node scripts/desktop-score.mjs <container> --id sbx_... --only hard --times 3 --agent 'claude -p --model claude-sonnet-5-6 --allowedTools "mcp__sandbox__desktop_*"'
```

The container of a sandbox is `agentry-sbx-<its id>`. Run the service with `AGENTRY_SANDBOX_PAUSE_MINUTES=0`, or it freezes the desktop between two jobs. An agent's run uses its own plan or key. Run `--try` after each change of the desktop image.
