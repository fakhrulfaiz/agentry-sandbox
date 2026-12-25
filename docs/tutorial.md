# Tutorial: your first sandboxes

In about fifteen minutes you make a computer for an agent, break it, bring it back, watch a desktop, and let Claude Code use one. You need nothing but [what the README asks for](../README.md#start). The first downloads may add some minutes.

## 1. Start

```sh
git clone https://github.com/fakhrulfaiz/agentry-sandbox.git && cd agentry-sandbox
pnpm install
pnpm standalone
```

Leave it running, and open the address it prints. Your key is in that address, so do not share it.

## 2. Make a sandbox

1. Press **New sandbox**.
2. Keep what is chosen, name it `first`, and press **Create**.

The page says what it is doing: downloading the image (only the first time), starting, preparing. When it says **Running**, open **Terminal** and type:

```sh
whoami; pwd
echo "print('hello from the sandbox')" > hello.py
python3 hello.py
```

You are the user `agent` in `/workspace`. Open **Files**: `hello.py` is there.

## 3. Save it, break it, bring it back

1. Press **Snapshot**. It saves the files of the workspace.
2. In the terminal, break something: `rm hello.py`
3. Open **Snapshots** on the left. When yours says **Ready**, press **Restore**, choose `first`, and press **Restore** again.

Back in **Files**, `hello.py` is there again.

## 4. Let it rest

Press **Stop**, then **Start**. Your files are still there, and so is everything you install with `sudo apt-get install`. You need not stop a sandbox yourself: after 5 minutes without use it goes to sleep, and after 30 it stops. It comes back when you use it.

## 5. Watch a desktop

1. Press **New sandbox**, choose **Desktop**, name it `desk`, and press **Create**. The image is about 1 GB.
2. **Screen** shows its browser, live. You are only watching.
3. Press **Take control**, click into the address bar, and open a site. While you are in control, an agent cannot click. Give it back with **Give control back**.

## 6. Give a sandbox to an agent

With [Claude Code](https://claude.com/claude-code), in a second terminal:

```sh
KEY=$(pnpm --silent show-token --agent)   # in the folder of Agentry Sandbox
claude mcp add --transport http sandbox http://127.0.0.1:3090/mcp --header "Authorization: Bearer $KEY"
claude
```

Then ask:

> Use the sandbox named first. Write a small Python program there that prints the first 20 prime numbers, run it, and show me the output.

The agent's files appear under **Files** of `first`. Your own computer was not touched. Cursor and other MCP clients need the same address and header.

Now let it use the desktop while you watch. Leave Claude Code, add the skill, and start it again:

```sh
npx skills add fakhrulfaiz/agentry-sandbox
claude
```

> Use the desktop named desk. Open wikipedia.org, search for "sandbox", and tell me what the first paragraph says.

A window opens with the screen of `desk`, and you see it click and type. Press **Take control** at any time.

## 7. A stronger wall

Press **New sandbox** and choose **Full VM** under **What it runs in**. The page then shows **Full VM** beside its name. Compare:

```sh
uname -r
```

The answer differs from the one in `first`: this sandbox has a Linux kernel of its own, so you could even install Docker in it. If Full VM cannot be chosen, your computer has no KVM; [Security](security.md) tells what else there is.

## 8. Tidy up

Delete each sandbox with the bin at the top right, and its snapshots under **Snapshots**. Stop the service with Ctrl+C. Your keys stay in `~/.agentry-sandbox` for the next time.

## If something goes wrong

| You see | Do this |
|---|---|
| A port that is already in use | Something else uses 3090: `AGENTRY_SANDBOX_PORT=3095 pnpm standalone`, and use 3095 in step 6 too |
| The place is not available | Start Docker, then try again |
| You are asked to sign in | Run `pnpm show-token` in the same folder, and paste what it prints ([more](keys.md#the-admin-key)) |
| You already have so many sandboxes | Delete or stop one, or raise the [limits](settings.md#limits) |

## Next

- Start with your own packages, files and sites: [templates](using.md#templates)
- Run sandboxes on a server, Kubernetes or a cloud: [places](places.md)
- Call it from your own program: [from a program](using.md#from-a-program)
