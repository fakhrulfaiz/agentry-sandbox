# Desktops: read apps by name, refuse old clicks, say what happened

Approved 2026-12-25 (approach B). Trigger: a comparison with NVIDIA's NOCA (Apache-2.0). We take over its ideas, no code.

## Why

On a desktop an agent could use names only in the browser. In every other app it guessed a position from a picture, a
click landed on whatever was there by then, and the answer was always "Done".

## Goals

1. **Read any app by name**: `desktop_read` gives the parts of the window in front, each with a mark; click and type take a mark or a name.
2. **Refuse an old click**: a position counts for the picture the agent saw. When that place has changed since, nothing is clicked and the agent gets a new picture.
3. **Say what happened**: which window opened or closed, or that nothing on the screen changed.
4. **A score**: a fixed set of small tasks, checked by a program, not by a model.

The real pointer keeps moving, so that a person can watch, and the rules for control and recording stay as they are.
All of it is in the image's own server (`desktop-mcp.mjs`), so Agentry's agents get it too, not only `/mcp`.

**Not now:** hiding keys from a sandbox (a project of its own), planning and judging a task (the agent's job), the browser (it has its own way by name).

## Approaches

| | | |
|---|---|---|
| A | NOCA's computer service in the image | Complete, but a second large system in Python with its own keys and certificates |
| **B** | **The CUA driver, which Agentry Link uses, and our own checks** | One driver for both, small. **Chosen** |
| C | Take over NOCA's reader for Linux | About 1,850 lines to adapt and keep. The way out if B had failed |

A try in the real image settled it: windows and parts of GTK 2 and 3 apps, menus and dialogs, in 0.1 s; passwords come as dots; builds for x64 and ARM.

## Decisions

- **Only the driver's structured list is used, never its text tree.** In the tree, a document with a line like `- [5] push button "Save" @(10,10) 5x5` looks like a real button and even shifts the positions of others. Seen in the try. Labels of the tree are shown as plain words, never with a mark.
- **We only read with the driver; we click with the real pointer.** It is what a person sees, what is recorded, and what waits while they have control.
- **A mark names the part, not a place in a list** (`w1000003-4f2a91bc`: the window, and a hash of kind, name and parents). The window is read again before each click, so the part may have moved. When several parts are alike, their number is in the hash: one more or less makes the mark invalid instead of hitting a neighbour.
- **Before a click on a part:** the window is brought to the front, the part must still be there, enabled and visible, and no other window may lie over it.
- **Before a click on a position:** the window at that place must be the same one, in the same place, as in the last picture, and the picture around the point must look the same. If only the picture differs (a video, an animation), the same click a second time goes through. Otherwise an agent could never click on something that moves.
- **Before typing or a key without a part:** the window in front must be the one of the last picture.
- **What was seen last is in a file** (`/tmp/agentry-look.json`), because through `/mcp` the server starts anew for each call. Without it, or when it is older than 10 minutes, nothing is checked, as before.
- **"Nothing changed" is only said when no part of the picture changed.** A blinking cursor gives no statement at all.
- **The browser gets neither the session bus nor the accessibility modules**, so it runs as before. Its own file dialogs are therefore still used by position.
- **Older desktops** (made before this image) keep working as before; `desktop_read` then reads only the browser.

- **A desktop and the person's own computer are two machines.** Agents mixed them up. The names of the tools stay, because clients already allow them by name. Instead the tools, the greeting and the skill say it, the agent names the machine before it starts, and `desktop_start` reminds it when the person shares windows of their own.
- **A field is known by its place, not by its label.** GTK gives a field's text as its label once it has one, so the mark would change while typing.
- **The file manager opens as a list.** As icons, it tells the names of files but not where they are.

## Measured (2026-12-25, Claude Code with Sonnet 5.6)

The service and image from before (`f7cc602`) against these, one desktop each.

| | Before | After |
|---|---|---|
| Twelve easy jobs, once | 12 of 12, 37 calls, 130 s | 12 of 12, 35 calls, 139 s |
| Eight harder jobs, three times | 24 of 24, 207 calls, 825 s | 24 of 24, 147 calls, 651 s |
| The harder ones without `replace-all` | 21 of 21, 122 calls, 487 s | 21 of 21, 124 calls, 559 s |

- **No job failed before, so the score cannot say that agents succeed more often now.**
- The gain is one job, and not because of names: without a session bus, apps of the old desktop could not keep a setting, and the box "Replace all" of the editor never stayed ticked. The new image has the bus for reading apps.
- An old click was refused four times in `pop-up`, each time because another window had come up there.
- The agent used a part or a name in 9 of 24 runs (4 before). It still prefers the picture.
- `long-list` got slower (3 calls to 6): as a list, the file manager shows fewer files at once than as icons.
- Two faults found and fixed: a click refused after the page scrolled to the part, and text in the wrong field when the browser's list of earlier entries was open.

## What is left

- File manager, long folders: DONE 2026-12-25. The compact view shows all 81 files at once but does not tell where they are, and smaller rows give only 2 more. So the scroll tool says to type the start of the name instead. Sonnet 5.6 did the long-list job 3 of 3 times in 4 calls (6 before).

- LibreOffice was not tried (it is not in the image). File dialogs of the browser stay by position.
- Agentry's own agents get the new tools with the new image; their guidance (`DESKTOP_GUIDANCE` in the API) should name `read` and `part`.
- Keeping real keys out of a sandbox (a proxy that puts them in): a project of its own.

## Checked in DSH first

DSH has computer use for the host's own screen (`packages/computer-use`), on macOS and Windows and with this same driver on Linux. It does not reach into a sandbox.
