# Agentry Sandbox

Give your AI agents a computer of their own: a Linux sandbox with a terminal, files, the internet and, if you like, a desktop you can watch. They can break it without breaking yours.

![A sandbox with a desktop. A person has taken control of the browser an agent was using.](docs/images/desktop.png)

- **Use it** on its page, over HTTP, or from any MCP client such as Claude Code and Cursor.
- **Run it anywhere:** Docker on your computer, a server over SSH, Kubernetes, Podman, Proxmox, Docker Sandboxes, E2B or Daytona. You sign in to all of them on the page.
- **It rests when you do:** an unused sandbox goes to sleep, then stops, and starts again when it is used.
- **Your network stays yours:** a sandbox reaches the internet but never your computer or your home network. You can limit it to a list of sites, or cut it off.
- **A container or a whole virtual machine:** you choose for each sandbox.
- **Desktops** with a browser: watch the agent live, take control, hand it back.
- **Snapshots** to go back to, or to start many sandboxes from.

## Start

You need [Docker](https://docs.docker.com/get-started/get-docker/), [Node 24](https://nodejs.org) and [pnpm 11](https://pnpm.io/installation).

```sh
git clone https://github.com/fakhrulfaiz/agentry-sandbox.git && cd agentry-sandbox
pnpm install
pnpm standalone
```

It prints an address with your key in it. Open that, and press **New sandbox**. The first one downloads its image, so it takes some minutes; later ones take seconds.

Your keys and data are in `~/.agentry-sandbox`. Nothing else is installed on your computer. To stop the service press Ctrl+C; sandboxes in Docker go on without it.

## Sign in

The address that `pnpm standalone` prints signs you in, and the browser remembers it for 7 days. When the page asks for a key, print your token and paste it:

```sh
pnpm show-token              # with pnpm standalone
sh docker/token.sh           # with Docker
```

Both make the token when there is none yet. [Keys and tokens](docs/keys.md) has the rest: development, a key for somebody else, and the tokens of other services.

## Give it to your agent

```sh
KEY=$(pnpm --silent show-token --agent)   # in the folder of Agentry Sandbox
claude mcp add --transport http sandbox http://127.0.0.1:3090/mcp --header "Authorization: Bearer $KEY"
```

Then ask, for example, "make a sandbox, clone this repository there and run its tests". It can also [use a desktop while you watch](docs/desktops.md#from-an-agent-of-your-own). Other MCP clients need the same address and header. For HTTP, see [Using it](docs/using.md#from-a-program).

## How safe is it?

A normal sandbox is a hardened container. That is good for your own agents on your own computer. For code you do not trust, or for other people, choose **Full VM** when you make the sandbox, which gives it a kernel of its own (needs KVM), or use gVisor. **This computer** in the list of places has no wall at all. [Security](docs/security.md) says what holds and what does not.

## Documentation

| | |
|---|---|
| [Tutorial](docs/tutorial.md) | Start here: your first sandboxes, step by step |
| [Using it](docs/using.md) | The page, templates, HTTP, MCP |
| [Places](docs/places.md) | Where sandboxes run, and how to set up each kind |
| [Keys and tokens](docs/keys.md) | Where to click to get each one: ours, Docker, E2B, Daytona, AWS, Proxmox |
| [Desktops](docs/desktops.md) | Screens, control, browsers, recording |
| [Your own computer](docs/computers.md) | Windows of your Windows laptop, live on the page and for Claude Code |
| [Snapshots](docs/snapshots.md) | Saving and restoring |
| [Security](docs/security.md) | The wall, the network, keys, running it for others |
| [Settings](docs/settings.md) | Every variable and limit |
| [On a server, with Docker](docker/README.md) | The published image, with Postgres |
| [How it works](docs/how-it-works.md) | The parts, and how [Agentry](docs/how-it-works.md#how-the-agentry-api-uses-it) uses it |
| [API](openapi/agentry-sandbox.yaml) | Every route, as OpenAPI |
| [Development](docs/development.md) | Building, testing, adding a place |
| [Changes](CHANGELOG.md) | What is new |

## Status

It works on Linux and in WSL. macOS, and Windows without WSL, have not been tried. Some kinds of place were tested only against stand-ins and not with a real account; [the table](docs/places.md) says which.
