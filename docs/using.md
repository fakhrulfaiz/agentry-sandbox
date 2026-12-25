# Using it

## The page

Open the address that `pnpm standalone` prints. The browser then stays signed in for 7 days. On the page you make, start, stop and delete sandboxes, open terminals, and see and upload files. A desktop also shows its screen live: you watch until you press **Take control**. **Screens** shows all desktops at once.

The key you sign in with decides what you see:

| | Access key | Admin key |
|---|---|---|
| Your own sandboxes, their snapshots and network logs, your usage | yes | yes |
| Overview, everybody's sandboxes and snapshots, places, access keys, limits | no | yes |

The printed address uses the admin key, so it opens everything. [Keys and tokens](keys.md) tells where to find or make each. The service checks the role as well, not only the page.

When the service runs for Agentry, sign in with an access key, or with an admin key to manage it. An admin key opens nobody's sandboxes there: name your own user in `AGENTRY_SANDBOX_ADMIN_OWNER` to also see your own. A key of the Agentry API does not work here.

## The life of a sandbox

| State | What it means |
|---|---|
| Running | You can use it |
| Asleep | Nobody used it for 5 minutes. It is frozen: programs and windows stay, it uses no processor. Any use wakes it (Docker places) |
| Stopped | Nobody used it for 30 minutes, or you stopped it. Its files stay. It starts again when you use it |
| Can't be reached | Its computer does not answer. Nothing is lost; press **Try again** |

**Keep running** on a sandbox turns off sleeping and stopping for it. **Reset** builds it anew from its template. A stopped sandbox is kept until you delete it, unless the service is set to [delete long unused ones](settings.md#sandboxes). The times and all limits are [settings](settings.md).

## Templates

A template says what a new sandbox starts with. Everything is optional:

| Field | |
|---|---|
| `image` | Any Linux image. Default: Debian with Python 3, Node 24, git, sudo and build tools |
| `packages`, `setup_commands`, `files`, `env` | Installed, run, written and set on the first start |
| `network` | `open` (the internet, never your own network), `sites` (only `allowed_sites`) or `off` |
| `isolation` | `standard` (a container), `strong` (gVisor) or `vm` ([a full virtual machine](#a-full-virtual-machine)). [Which one](security.md#the-wall) |
| `resources`, `gpus` | CPUs, memory, GPUs |
| `place` | [Where it runs](places.md) |

The workspace is `/workspace`, and the agent is the user `agent`, who may use `sudo`. What you install stays when the sandbox stops, and goes when you delete or reset it.

## A full virtual machine

Choose **Full VM** under **What it runs in**, or `"isolation": "vm"` in a template. The sandbox then has a Linux kernel of its own instead of sharing the host's, and is used like any other: the same images, terminals, files, desktop, network rules, sleeping and stopping. Docker can be installed and run in it.

[How it works](how-it-works.md#inside-a-full-virtual-machine) explains it, with KVM and QEMU.

It needs a [Docker place](places.md) on an x86-64 machine with KVM: most computers and servers, WSL2 on Windows 11, but few machines rented from a cloud. Where it cannot work, it cannot be chosen. The page and `runs_in` in the API say what each sandbox runs in.

| | Container | Full virtual machine |
|---|---|---|
| First start with an image | right away | about half a minute more, once, to make its disk (about as large as the image) |
| Start again after a stop | under a second | 2 to 3 seconds |
| Memory while doing nothing | a few MB | about 200 MB |
| Work of the processor | as the host | up to a quarter slower |
| Writing to disk | as the host | about 5 times slower for large files, 2 times for many small ones |

These numbers are from one laptop with WSL2. The system and `/workspace` may each grow to 20 GB ([setting](settings.md#sandboxes)). GPUs, saved browser profiles, and snapshots of more than the workspace do not work in it.

## From a program

```sh
URL=http://127.0.0.1:3090
KEY=$(pnpm --silent show-token --agent)   # in the folder of Agentry Sandbox

curl -X POST $URL/v1/sandboxes -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{ "name": "first", "template": { "packages": ["ripgrep"], "network": "sites", "allowed_sites": ["github.com"] } }'
curl $URL/v1/sandboxes -H "Authorization: Bearer $KEY"
```

A create answers at once with the state `provisioning` and a `progress`; ask again until it is `running`. Every route is in [`openapi/agentry-sandbox.yaml`](../openapi/agentry-sandbox.yaml). A TypeScript client is [`src/client/`](../src/client/).

When several people share a service, each request says whose sandboxes it means with `X-Agentry-Owner`, or uses an access key made for one person (**Access keys** on the page), which needs no header. Commands and files go through `/v1/sandboxes/{id}/envd/`, which speaks [envd](how-it-works.md#envd)'s protocol, and any port of a program inside through `/v1/sandboxes/{id}/ports/{port}/`.

## From an agent (MCP)

Any MCP client, such as Claude Code or Cursor, can use sandboxes:

```sh
claude mcp add --transport http sandbox http://127.0.0.1:3090/mcp --header "Authorization: Bearer $KEY"
```

The tools are `sandbox_list`, `sandbox_create`, `sandbox_start`, `sandbox_stop`, `sandbox_delete`, `sandbox_exec`, `sandbox_read_file`, `sandbox_write_file`, `sandbox_snapshot`, `sandbox_restore`, `sandbox_list_snapshots` and `sandbox_delete_snapshot`, and for [desktops](desktops.md#from-an-agent-of-your-own) `desktop_start`, `desktop_screenshot`, `desktop_zoom`, `desktop_open`, `desktop_read`, `desktop_click`, `desktop_type`, `desktop_key`, `desktop_scroll`, `desktop_drag`, `desktop_move` and `desktop_steps`. For windows of [your own computer](computers.md#let-claude-use-a-window) there are `computer_list`, `computer_read`, `computer_zoom`, `computer_click`, `computer_type`, `computer_key`, `computer_scroll` and `computer_steps`. An access key acts only for its owner, can be [limited](keys.md#a-key-that-may-do-less), and limits and network rules apply as for everybody. There are no interactive terminals over MCP. In a shared service, make a key for each person under **Access keys**; it is shown once.

## Without a container

`"place": "this-computer"` runs the sandbox directly on this computer. **It is not isolated:** its commands can do whatever you can. Use it for your own work, not for code you do not trust.

- It works in a new folder, or in one of yours with `"workspace_path": "/home/you/project"`. Deleting the sandbox deletes the new folder, and never one of yours.
- Commands do not see the keys of this service. Stop, and stopping the service, end what they started, unless a program moved itself to a session of its own.
- Files, commands, input and port preview work. Terminals, watching folders, packages, network and resource limits do not.
- Linux and macOS (tried on Linux only). On Windows use Docker.
- It is on for `pnpm standalone` and off otherwise (`AGENTRY_SANDBOX_THIS_COMPUTER=on`). When it is on, everyone with a key of the service can run commands as the user the service runs as.
