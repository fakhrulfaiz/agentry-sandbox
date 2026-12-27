# How it works

```
You, on the page ─┐
A program (HTTP) ─┼─►  Agentry Sandbox  ─►  a place  ─►  a sandbox
An agent (MCP) ───┘    keys, owners,        Docker,       envd inside: commands,
Agentry ──────────┘    limits, relay        Proxmox, …    terminals, files
```

1. A **request** says what to do and proves whose sandbox it is about.
2. The **service** checks the key, the owner and the limits, and keeps the records (SQLite on its own, Postgres with Agentry).
3. The **driver** of a [place](places.md) makes the machine: a container, a pod, a virtual machine.
4. The **setup** is then the same everywhere (`src/places/bootstrap.ts`): the user `agent`, packages, files, setup commands.
5. Commands, terminals and files go through the service to **envd**, a small program in the sandbox. The sandbox itself has no open port.

A sandbox that nobody uses is frozen, then stopped, and starts again when somebody does.

## The pieces inside a sandbox

| Piece | Where | What it is |
|---|---|---|
| **envd** | its own daemon, port 49983 | E2B's open-source in-sandbox daemon (Apache-2.0, built unmodified from a pinned commit). The service injects it into every sandbox, so any image works as a template (E2B sandboxes ship it already). |
| **DSH runtime** | `/opt/agentry/dsh` | DeepSeek Harness's remote helper plus a Node runtime, injected the same way ([below](#the-deepseek-harness-helper)). |
| **agent user** | the sandbox's OS | A user named `agent` with passwordless sudo (except on a machine over SSH, where the agent is the SSH login user). |
| **workspace** | `/workspace` on new sandboxes | The sandbox's working disk. Files here show in the web app's Files list. |
| **home** | `/home/agent` | Ordinary home: `pip --user` packages, dotfiles. Not shown in the Files list. |

The default image (`ghcr.io/fakhrulfaiz/agentry-sandbox:1`) is Debian with Python 3, Node 24, pnpm, git, sudo and build tools. Packages, setup commands and installed software live in the container's own disk: they survive stop and start but not delete or Reset (Reset rebuilds the container from its template and keeps the workspace).

### envd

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

### Agents shared by sandboxes

An agent such as Claude Code is about 400 MB. It is downloaded once for each Docker machine, when somebody first needs it, into the volume `agentry-brains`. Every new sandbox there sees that volume read-only at `/opt/agentry/brains/<agent>/<version>/`, so nothing is copied and no sandbox can change what the others run. The two newest versions stay.

We do not put Claude Code in an image of ours: it is not ours to hand out. Full VMs, Kubernetes, E2B, Daytona and Proxmox do not have the volume; there Agentry installs the agent in the sandbox, as before.

## Inside a full virtual machine

[Full VM](using.md#a-full-virtual-machine) is a real virtual machine. Two things run it together:

| | KVM | QEMU |
|---|---|---|
| What it is | a part of the Linux kernel | an ordinary program |
| Its job | lets the machine's code run directly on your processor, walled off from the rest | is the computer around that processor: memory, disks, network card, starting and stopping |
| Without the other | does nothing by itself: a program has to use it | works, but imitates the processor in software, which is many times slower. We never do that: without KVM, **Full VM** cannot be chosen |

QEMU runs in a small container, so `docker ps` shows a container for such a sandbox too:

```
container sandbox    your computer ─ container ─ the agent
Full VM sandbox      your computer ─ container ─ QEMU ─ a Linux of its own ─ the agent
```

1. The files of the sandbox's image are copied into a disk, once for each image. That is why the same tools are inside.
2. A container without rights starts from the image `agentry-vm`, which holds QEMU and a Linux kernel. It gets `/dev/kvm`, the door to KVM.
3. QEMU starts a machine with its own processors, memory and two disks: one for the system, one for `/workspace`. It is a small server without a screen or a BIOS, and runs Linux only.
4. That machine starts its own Linux, and envd in it. From there it is used like any sandbox.

The container around it is there so that stopping, limits and network rules work as for every sandbox, and as a second wall. To see that the kernel is another one, run `uname -r` in the sandbox and on your computer.

You do not choose the program that runs the machine; the place decides. Docker places use QEMU, [Proxmox](places.md#proxmox) uses its own QEMU, and [Docker Sandboxes](places.md#docker-sandboxes) uses Docker's.

## How the Agentry API uses it

- The API's `sandbox` provider maps *environments* to sandboxes. An environment is one sandbox plus its record (name, template, place); a *template* is a saved setup; a *provider* is a kind of backend (`local` or `sandbox`).
- A chat attached to a sandbox environment runs its DSH tools there. Any chat can also manage sandboxes through the `sandbox_*` tools (create, exec, start, stop, delete, `sandbox_pull`, `sandbox_push`); creating or deleting asks the user first.
- The web app shows environments, templates, providers and places, starts and stops sandboxes, browses files, and opens terminals, all through the API.

## What it does not do

- It does not run agents, store chats or have user accounts. Owners are names that the caller gives.
- It makes no machines at cloud providers. It can turn one of yours [at AWS](places.md#let-it-start-and-stop-by-itself-aws) on and off.
- No public addresses for what runs in a sandbox.
- Podman on another machine, and providers such as Modal, are not supported yet.

## Third-party

`envd` and its API description (`third_party/envd/`) come from [e2b-dev/runtime](https://github.com/e2b-dev/runtime) under the Apache License 2.0, unmodified. See `third_party/envd/LICENSE` and `NOTICE.md`.
