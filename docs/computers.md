# Windows of your own computer

Let Claude Code use windows of your own Windows laptop, and watch them on the page of Agentry Sandbox. A small app on the laptop, **Agentry Link**, connects them. You choose which windows; all others stay private.

You can also take control of a window yourself, from the page.

## Connect a computer

1. Start Agentry Link on the laptop.
2. On the page, open **Computers** and press **Connect a computer**. It shows an address and a code.
3. Copy both into the app. The code works once, for 10 minutes.
4. Tick a window in the app. It appears on the page; press it to watch.

Use Chrome or Edge to watch. Windows may warn about an app that is not signed, or that few people have run yet: press **More info**, then **Run anyway**.

## Let Claude use a window

Claude Code needs the `/mcp` of the service, as for sandboxes ([how to connect it](using.md#from-an-agent-mcp)). Start a new chat after an update, so that it sees the new tools. Then say that you mean your own window, or it will take a desktop in a sandbox:

> In the Excel window I shared from my laptop, put the total of column B in B12.

| Tool | Does |
|---|---|
| `computer_list` | Your computers and the ticked windows |
| `computer_app` | Asks for a program, or lists those there. See [below](#let-agents-ask-for-programs) |
| `computer_read` | One window: its parts as text, and a picture |
| `computer_zoom` | A part of the window at full size, for small text. Needs Agentry Link 0.2.2 (0.1.2 on Linux) |
| `computer_click`, `computer_type`, `computer_key`, `computer_scroll` | One action, then a new picture |
| `computer_steps` | Up to 10 of these with one call, which is much faster. It ends early when one does not work or something opens |

- **Any agent with an access key of yours can use a ticked window**, as you could, unless the key [may do less](keys.md#a-key-that-may-do-less). Untick it when the work is done.
- **Excel** works by cell names, not by aiming. A table of 6 cells takes about 4 seconds. The app reads the cells back and types again what Excel missed. When a cell cannot be selected, such as one cut off at the edge of the window, nothing is typed. Charts, pictures and dragging still need positions, so they are less exact.
- Dialogs of a ticked window, such as "Save as", are included.
- Some programs, such as Chrome, take typing only in front. The app then brings the window forward for a moment. Turn off **May bring a window to the front** if that disturbs you; those programs then refuse typing and keys.
- An agent cannot paste what you copied, only what it copied itself. **May paste what you copied** allows it; it could then read a password you copied. [What this does not stop](security.md#your-own-computers).
- **What was done** in the app lists each action, without the typed text. **Activity** on the page also says with which key.
- Programs that run as administrator cannot be used.

## Let agents ask for programs

You are not at the laptop, or do not want to open and tick each window? Turn on **Agents may ask for programs** in the app, once. It is off at first. Then say, for example:

> Open Excel on my laptop and make a table of my costs.

- You are asked about each program. In Agentry the question is in the chat, with **Allow** for this chat or **Always allow**. An agent that comes another way, such as Claude Code with an access key, is asked about on the laptop.
- The program opens if it is not open yet, and **all its windows** are shared, also those with your own work, and new ones that open later. Nothing else is.
- Browsers, mail and chat programs have no "Always allow": they are asked about in each chat, because they are signed in as you.
- Known terminals, code editors, system tools, remote control programs and password managers are refused. A list cannot know every such program, so read the name before you allow one.
- A program that another one opens, such as a game from its launcher, is not shared by that. The agent hears its name and has to ask you for it. Link remembers on this computer what opens it, so the next time the agent knows where to begin. (Agentry Link 0.4.0 on Windows.)
- Sharing ends when you untick one of its windows, press **Stop sharing**, restart the app, or when no agent used the program for an hour.
- Some programs of the Microsoft Store, such as Calculator and Settings, cannot be asked for.

It needs Agentry Link 0.3.0 (0.2.0 on Linux, where you type `a`).

## Control a window yourself

1. In the app, turn on **May be controlled from the page**. It is off again after each start of the app.
2. On the page, open the window and press **Take control**.
3. The first time, the laptop asks if it may. Press **Allow** there if both show the same number. The browser is then allowed until **Stop sharing**, a restart of the app, or 12 hours.

The page can also be Agentry's: **Sandboxes**, then your computer. It is another address, so that browser is asked once more.

Your mouse and keyboard now work in that window, with the real mouse of the laptop, so nobody else can use it meanwhile. The window has an orange border and a bar with **Stop**. Agents wait, and must read the window again after.

- Give it back with **Give back**, or hold Esc for 2 seconds. It also ends after 2 minutes without use, when the laptop is locked, or when the connection is lost.
- Somebody who uses the laptop comes first: the page then waits 2 seconds.
- A dialog, such as "Save as", is a window of its own. Its button appears at the top; press it to go on there.
- The Windows key, Alt+Tab, Ctrl+Esc and Ctrl+Alt with another key are refused. The browser keeps some keys for itself, such as Ctrl+W.
- The page must be open at an `https` address, or at `http://127.0.0.1` on the service's own computer.

## See your whole screen

Only for you, never for agents. In Agentry Link on Windows, tick a display under **Your whole screen**. In Agentry, open **Sandboxes**, your computer, and pick the display.

- The first time, a question on the computer shows a number. Allow it only when your browser shows the same one. A browser is remembered for 12 hours, or until Agentry Link closes.
- A border is around the display while you watch it.
- **Take control** also needs "May be controlled from the page". The windows of Agentry Link itself take no clicks from the page.
- It ends when you untick it, press **Stop sharing**, lock the computer, close Agentry Link, or after an hour in which nobody watched.
- The picture is encrypted between that computer and your browser. The service in between passes it on and cannot see it. A shared window has no such seal: the service can see that one.
- Agents cannot find it, read it, or act on it.

It needs Agentry Link 0.3.0, and Agentry of the same day. The page of the sandbox service itself does not show it. On Linux it works [a little differently](#your-whole-screen-on-linux).

## Stop

- **Press Esc twice** (Windows) to stop agents within a second, in any program. Your windows stay ticked. Press **Let agents go on** in the app or its tray menu when you want them back. Only your own keyboard counts: agents press Escape too, and that stops nothing.
- **Stop sharing** in the app, in its tray menu or on the page unticks everything, and breaks off what an agent is doing. Ctrl+Alt+S does the same while a window is shared.
- Closing the app's window does not stop it; it stays in the tray. **Quit** in the tray menu does.
- **Remove** on the page, or **Disconnect** in the app, ends the connection. You need a new code to connect again.

After a restart of the app nothing is ticked.

## What to know

- The app says **Being watched** or **An agent is using it** next to a window, and its tray icon changes.
- A minimized window has no picture. Open it on the laptop.
- When the laptop's screen is off, Windows draws only a few pictures a second, so the video is slow. When the laptop sleeps, it stops.
- There is no sound. A dialog is a window of its own in the list, so it is not in the picture of its window.

## A Linux computer

Agentry Link for Linux runs in a terminal instead of a window. It needs the GNOME desktop, version 45 or newer (`gnome-shell --version`), and somebody signed in to it. The steps are for 45 to 49 (Fedora 43 has 49); for newer ones see [GNOME 50](#gnome-50-and-newer).

1. Install it: `sudo dnf install ./agentry-link-<version>-1.x86_64.rpm` ([build it](development.md#agentry-link)).
2. `agentry-link setup`, once. It offers two things: a GNOME shortcut that stops agents at once (**Ctrl+Super+Esc**), and a small GNOME extension that reads and pictures windows. Log out and in after.
3. `agentry-link connect <address>`, and type the code from the page.
4. `agentry-link`. Type the number of a window to share it, and again to stop.
5. Type `k`, once. GNOME asks if keys and the mouse may be used: turn on **Allow Remote Interaction**, then press **Share** within 10 seconds.

Without step 5 agents can still read a window, press its buttons and fill its fields.

What is different from Windows:

| | Windows | Linux |
|---|---|---|
| Live video | Yes | Yes; GNOME asks you which window ([how](#live-video-on-linux)) |
| Control by hand from the page | Yes | [The whole screen](#your-whole-screen-on-linux), not one window |
| A dialog that a shared window opens | Shared with it | Share it yourself; the agent is told to ask you |
| Pasting | An agent can paste what it copied itself | Off, unless you type `p` |
| Terminals | You are warned | Never offered |
| Stop agents, windows stay shared | Esc twice | **Ctrl+Super+Esc**, once you added it (`e`, or at `setup`). `g` lets agents go on. Change the keys in GNOME's Settings, Keyboard, Custom Shortcuts |
| Stop everywhere | Ctrl+Alt+S | `s`, or `agentry-link stop` |
| Updates | By itself, when signed | Install the newer `.rpm` |

While GNOME itself asks something, such as a password, it takes every key, so the shortcut works again only after that question is closed.

`agentry-link remove` takes out the extension, the shortcut, the permission and the connection. Tested on Fedora 43 with GNOME's text editor and calculator. Excel's way of filling cells is not there for LibreOffice.

### Live video on Linux

When somebody opens a shared window on the page, the terminal says which one, and then GNOME asks which window to show: pick that one and press **Share**. GNOME shows an orange mark at the top while a picture is taken.

- Nothing is captured while nobody watches. The capture also ends when you stop sharing, stop the agents (**Ctrl+Super+Esc**), press GNOME's orange mark, or Link ends or loses the connection.
- GNOME is asked once for each window you share, not each time somebody watches. It may ask again, for example when the program has more than one window.
- After **Cancel**, the page shows no live picture of that window and nothing asks again. Type `v` to be asked again, or stop sharing the window and share it again.
- **Look at what you pick.** GNOME does not tell Link which window it was. Link refuses a window of clearly another size than the shared one; another window of about the same size, such as two maximized ones, cannot be told apart, and would be shown.
- One window cannot be controlled by hand from the page. Your whole screen can.

### Your whole screen on Linux

Only for you, never for agents. Needs Agentry Link 0.3.0, and works on every GNOME from 45, also 50.

1. Type `w` in Agentry Link. GNOME asks which screen. To use the mouse and keyboard too, turn on **Allow Remote Interaction**. Press **Share**.
2. In Agentry, open **Sandboxes**, then your computer.
3. The first time, the terminal shows a number. Type `y` only when your browser shows the same one.

- GNOME shows its orange mark while the screen is shared. Nothing is captured while nobody watches.
- It ends when you type `w` or `s`, press **Ctrl+Super+Esc** or GNOME's mark, lock the computer, close Link, or after an hour in which nobody watched. After that, GNOME asks again.
- Move your own mouse and the browser has to wait 2 seconds.
- While one browser controls the screen, no other one can be allowed: whoever controls it could type the `y`.
- Letters that are not on this computer's keyboard are not typed, such as é on a US one.
- Whoever controls the screen can use everything on it, also the terminal with Link.

Tested in containers with GNOME 50 and 49, each with one screen; not yet on a real laptop.

### GNOME 50 and newer

Fedora 44 has GNOME 50. The extension ended whole sessions there ([trycua/cua 3985](https://github.com/trycua/cua/issues/3985)), so Link does not use it: step 2 offers only the shortcut, and step 5 is not needed. A program is in the list only while it has one window. Link turns GNOME's accessibility on (`toolkit-accessibility`), and a browser that was open before must be closed fully and opened again to be in the list. Agents can then read a window, press its buttons and fill its fields by their numbers. What does not work: pictures for agents, keys, scrolling and the mouse. [Live video](#live-video-on-linux) works, as it does not use the extension.

A program is in the list only while it has one window open, because without the extension two windows of one program cannot be told apart. When a second one opens, the sharing of that program stops.

Tested in a container with Fedora 44 (GNOME 50), the calculator and the text editor, live video included. Live video was also tested on GNOME 49 (Fedora 43). Not tried on a computer with a graphics card or a scaled screen.

## Another computer than the one of the service

The app accepts `https` addresses, and `http` only for its own computer (`http://127.0.0.1:3090`). With [Tailscale](https://tailscale.com) on both computers, `tailscale serve --bg 3090` on the service's computer gives an `https` address that only your own devices reach. Open the page at that address, so that the dialog shows it too. The connection goes out from the laptop, so no port is opened there.

## Install and update

There is no download yet. When there is, it is `Agentry-Link-Setup-<version>.exe` on the newest **Agentry Link** release of this repository. Until then, [build it](development.md#agentry-link).

- The installer is for your user only and never asks for an administrator. Your connection and settings stay through updates, and after an uninstall.
- A signed, installed app looks for a newer version when it starts and every 4 hours, and downloads it. It then says **Version … is ready**; nothing is installed until you press **Restart and update**, which works only while nothing is shared. After the restart nothing is ticked, as always.
- An app that is not signed, or that runs from the folder `win-unpacked`, never updates itself. Install the newer one over it.

What the service sees and keeps: [Security](security.md#your-own-computers).
