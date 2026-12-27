# Security

An agent in a sandbox may do anything there. This page says what keeps it there.

## The wall

| `isolation` | What it is | For |
|---|---|---|
| `standard` | A container: Docker's default seccomp profile, few capabilities, no privileges, no folders of the host, no Docker socket, limits on CPUs, memory and processes | Your own agents |
| `strong` | The same under gVisor, which answers most system calls itself in place of the host's kernel. Not with GPUs | Code you do not trust |
| `vm` | [A full virtual machine](using.md#a-full-virtual-machine) with its own kernel, on Docker places with KVM | Other people's agents |
| A place with virtual machines | The same, made by [Proxmox or Docker Sandboxes](places.md) | Other people's agents |

Containers share the kernel of their host. A hole in that kernel can let a program out of a `standard` sandbox.

To get out of a virtual machine, a program needs a hole in QEMU or KVM. It then finds itself in a container with no capabilities, no folders of the host and only `/dev/kvm`. The network rules below hold outside the machine, so being root in it does not change them.

**gVisor** must be installed on the machine by you: get `runsc` from [gVisor](https://gvisor.dev/docs/user_guide/install/), then `sudo runsc install` and `sudo systemctl restart docker`. `docker info --format '{{json .Runtimes}}'` shows it. Where it is missing, `strong` is refused, never replaced by `standard`.

Two places have **no wall**: [this computer](using.md#without-a-container) and [a machine without containers](places.md#a-machine-without-containers).

## The network

| `network` | A sandbox reaches |
|---|---|
| `open` | The internet. Not the host, not your own network, not the metadata addresses of cloud providers, not other sandboxes |
| `sites` | Only the hosts in `allowed_sites`, such as `github.com`, `*.github.com` or `api.example.com:8443` (at most 200) |
| `off` | Nothing |

Names are looked up at the host's own name server. When that is on your own network, such as your router, the firewall lets a sandbox reach its port 53 and nothing else there.

Nothing connects **in**: there is no public port and no SSH. You reach a sandbox only through this service.

`sites` works through a proxy (one container for each Docker machine). It does not open HTTPS, resolves names itself, and refuses names that lead to a private address. Programs find it through `HTTP_PROXY` and `HTTPS_PROXY`; one that ignores those reaches nothing. What a sandbox asked for is kept for 7 days: host, port, allowed or not, and bytes, never paths or contents (`GET /v1/sandboxes/{id}/network-log`). Name lookups still go to Docker's resolver.

`PUT /v1/sandboxes/{id}/network` changes the network of one sandbox, at once when it runs. Programs that are already running keep their old proxy settings until the sandbox is started again.

The rules are the host's firewall (`iptables`), checked again every minute. `AGENTRY_SANDBOX_EGRESS=off` turns them off; do that only when something else does this work.

## Keys

- **Of the service:** only SHA-256 hashes are stored. The key you sign in with becomes a signed cookie of 7 days, which ends when the key is revoked. Changes need the page's own origin.
- **Of each sandbox:** the helper inside answers only with a token made from the service's secret and the sandbox's id. It is not stored and not given to callers.
- **Of places:** encrypted with the service's secret, never returned, not even to an admin.
- **What you put into a sandbox** (`env`, files) can be read by the agent in it. Give it only keys that may leak, with the least rights.

## Your own computers

With [Agentry Link](computers.md) a computer shows windows to its owner, and lets agents use them:

- Only windows ticked in the app are sent, and only while somebody watches or an agent asks. Dialogs that such a window opens are included. The page and the service cannot tick one. The titles of ticked windows are sent too.
- **Every access key of the owner can use a ticked window**, not only watch it, unless the key [may do less](keys.md#a-key-that-may-do-less): read, click, type, press keys, scroll. The app checks each request against its own list, so the service cannot reach other windows either.
- An agent can do all that you can do in that window: open and save files, send a mail, run a command in a terminal. Tick only what the work needs. The app warns at terminals, browsers and password managers.
- **An agent cannot paste what you copied** with Ctrl+V or a Paste button, only what it copied itself. **May paste what you copied** in the app allows it. This is not complete: with a click by position, a right-click menu or a menu key it could still paste. So do not keep a password on the clipboard while a window is ticked.
- Text in a window, such as a mail or a web page, can try to trick an agent. Watch it when much depends on it.
- Keys that leave the window (Windows key, Alt+Tab, Ctrl+Esc) are refused. The app cannot read files by itself, and starts a program only as follows.
- **Agents may ask for programs** is off until you turn it on in the app. The app keeps the list of what can be asked for, refuses known terminals, code editors, system tools and password managers, and shares only the windows of the program. It asks you itself, except when Agentry says, with the service key, that it asked you in the chat. So whoever has the service key, or takes over the service, could open a program that is on the list without a question; leave the switch off if you do not trust the service that far. Office programs and others can run macros and open other programs, so allow only what the work needs.
- The app keeps the last 200 actions until it is closed, without the text that was typed.
- **Control by hand from the page** needs four things, and the app checks all of them, not the service: the switch in the app is on, the window is ticked, you allowed this browser on that computer, and each message is sealed with that browser's own key, which cannot be copied out of it. An access key alone is not enough, so an agent cannot use it. A server with the service key, such as Agentry, can ask for control in the name of its user; the four checks are the same. The service passes the messages on, but cannot read, change or repeat them.
- What this does not stop: the service also delivers the page, so whoever takes over the service could change the page while you control. Somebody at your open browser can take control until you press **Stop sharing**. A window that opens under the mouse in the same few milliseconds may get a click.
- **On Linux** any program you run could ask GNOME's extension for the names and pictures of your windows, because GNOME does not check who asks. Windows allows its programs the same. The key of the connection is in a file only your user can read, like a key of SSH. Terminals cannot be shared, and keys that open something of the desktop, such as Alt+F2, are refused.
- **An agent waits while you use the mouse and keyboard.** You share one mouse and one keyboard, and some windows take keys only when they are in front. Agentry Link does that only when you have not touched them for a second, and gives up after ten. It cannot see a click that comes in the middle of a piece of typing: some of that text can land in the window you clicked. Filling a field by its number does not have this, where the app takes it in the background.
- **A whole screen** is for the person alone. It is in a list of its own, which no tool and no access key gets. Its video is sealed with a key (AES-256-GCM) that Agentry Link gives only to a browser the person allowed on that computer, over the sealed connection above. The service passes on what it cannot open. As with control by hand, the page itself comes from Agentry: whoever controls that server could change the page. On Linux, GNOME itself asks before a screen is shared and gives the mouse and keyboard only with **Allow Remote Interaction**.
- The connection goes out from that computer. No port is opened on it.
- The service passes the video of windows on and stores neither it nor the titles. It can see both, so use a service you trust. The way there is HTTPS, or stays on the same computer.
- The code works once, for 10 minutes. After it the app has a key that opens only this connection. The service keeps its SHA-256 hash; on the computer Windows encrypts it.
- A shared window shows all that is in it: other tabs of a browser, a password you make visible.

### Updates of Agentry Link

The app can click and type on your computer, so it takes an update only when all of this holds:

- The app itself is signed and installed. Otherwise updating is off.
- It comes over HTTPS from one release of this repository (`link-update`), whose address is fixed in the app.
- The version is newer than the one that runs.
- Windows finds the installer's signature good, the signer is the publisher of the app, and the file itself says it is Agentry Link of that version. Another program or an older version signed by the same publisher is refused.
- You press **Restart and update** while nothing is shared. The file is checked again just before it runs.

What this does not stop: whoever holds the signing key can make an update that the app accepts, and whoever can change this repository's releases can keep a newer version from you. A program that already runs as you can change the installed app, which needs no administrator.

## Who sees what

Each sandbox, snapshot and connected computer belongs to one owner. Those of others answer 404, as if they did not exist. An access key belongs to one owner; an admin key also manages everything. A key of the whole service (`AGENTRY_SANDBOX_API_KEYS`) may name any owner, so give it to programs like the Agentry API and not to people.

## What is written down

**Activity** on the page lists what was done with your sandboxes and computers, and with which key, also what was refused. It is kept for 30 days, at most 5,000 entries for each key. A key that [may do less](keys.md#a-key-that-may-do-less) cannot see it. It never holds what was typed, what follows the first word of a command, or the title of a window. It is a help for you, not proof: a program inside a sandbox can do things that no request asked for, and those are not in it.

## When a connection ends

A live window, the screen of a desktop and a terminal keep one connection open for long. It ends at once when you sign out, or when the key it came with is revoked or may do less. Those of the page also end with its session, after 7 days. Only the connection ends: a command that was started in a sandbox may go on there.

The page's cookie is marked `Secure` when you sign in at an `https` address.

## Running it for others

- The service listens on `127.0.0.1`. Put a proxy with HTTPS in front before others use it.
- Who may use the Docker socket is as good as root on that machine. Give the service a machine of its own, or a remote [place](places.md).
- Turn off [this computer](using.md#without-a-container), set [limits](settings.md#limits), and use `strong`, `vm` or a place with virtual machines.
