# Agentry Link: control a window by hand from the page

Status: stages 1 and 2 are built (2026-12-24). Stage 2 is tested with a real browser and a pretend laptop; **stage 0 and the tests by hand on Windows are still owed**, because they need a computer that nobody is using. Do them before a release. It continues [the design of Agentry Link](2026-12-24-agentry-link-design.md).

## What it should do

You open a shared window on the page and press **Take control**. Your mouse and keyboard then work in that window on the laptop. Claude waits while you do. This works on the same computer, or from another one over Tailscale.

**For whom:** the owner of the laptop, who lets Claude work in a window and steps in when needed: to sign in, to correct something, to finish.

**It is not a second AnyDesk.** No sound, no files, no signing in to Windows after a restart, no help for other people's computers. Who needs that should use RustDesk or AnyDesk beside it.

It fails, even if it works, when an agent or a stranger can use it, when input lands in a window nobody ticked, or when the person at the laptop cannot stop it at once.

## What we found

**In our own code**

1. **The service cannot tell you from an agent.** The access key that Claude Code uses also signs in to the page (`POST /v1/session`). So "comes from the page" proves nothing. Control needs a proof that no agent has.
2. **A live view goes on after sign-out.** The key is checked only when the view opens. Revoking the key does not end it. Fixed in stage 1, also for the screen of a desktop.
3. **The page's cookie is not marked `Secure`,** also on an `https` address. Fixed in stage 1.
4. **An agent can press Ctrl+V in a shared window.** That pastes what you copied last, perhaps a password, and the agent can read it. Stage 1 refuses Ctrl+V and a Paste button. A click by position or a menu can still paste.
5. The Origin check, the `SameSite=Strict` cookie and one-time codes are in place. They stop other web sites from opening our sockets.
6. Input that is sent to a window in the background is not reliable: Excel lost about 1 in 12 cells that way. And while somebody uses the laptop, Windows may refuse to bring a window to the front. We saw both on 2026-12-24.

**Outside**

- **Agreement at the computer itself is the normal way.** Microsoft's Quick Assist shows the screen first; control is a second request that the person allows or denies ([Microsoft](https://learn.microsoft.com/en-us/windows/client-management/client-tools/quick-assist)).
- **The person at the computer wins.** Chrome Remote Desktop blocks remote input for 2 seconds after each real mouse move or key press, and lets go of all pressed keys ([source](https://github.com/chromium/chromium/blob/main/remoting/host/remote_input_filter.h)).
- **Good tools still get abused.** RustDesk advises approval by a click, a second factor, and a list of trusted devices that is kept short. It also says that none of this helps when somebody is talked into allowing it ([RustDesk](https://rustdesk.com/blog/rustdesk-and-remote-access-scams)). US agencies list AnyDesk and TeamViewer among the tools attackers misuse ([CISA](https://www.cisa.gov/resources-tools/resources/guide-securing-remote-access-software)).
- **Long connections need their own checks:** each message, its size, how many, and an end when the session ends ([OWASP](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html)).
- **Windows sets limits.** A program can send input only to programs with the same rights or fewer, and gets no error when Windows blocks it ([SendInput](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput)). Bringing a window to the front is allowed only in some cases ([SetForegroundWindow](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setforegroundwindow)).
- **Passkeys do not work on `http://127.0.0.1`,** only on `localhost` or a real name with `https`, such as the Tailscale one ([web.dev](https://web.dev/articles/webauthn-rp-id)).
- **WebSocket is good enough to start.** One team replaced WebRTC with it for a remote desktop and measured 20 to 30 ms less delay on good networks. On a network that loses data, the picture stalls ([Helix](https://blog.helix.ml/p/we-killed-webrtc-and-nobody-noticed)). It is one team's number, so we measure ours.
- **What an agent sees on the screen can trick it.** Limits outside the agent protect best ([paper](https://arxiv.org/abs/2601.09923)). So all rules here are enforced by the app, not asked of the agent.

## Checked in DSH first

DSH has computer use for agents and shows a window live inside its own desktop app, but nothing for control by hand from a page. We reuse our own things: the control lock of the sandbox desktop (`images/sandbox-desktop/screen-server.mjs`: one holder, ends after 120 s without use) and how the web app sends mouse and keys (`RemoteScreen.tsx` in agentry-web).

## Ways to do it

| | For | Against |
|---|---|---|
| **A. Real Windows input from the app** (`SendInput`) (chosen) | Fast. Works as if you sat there, also dragging, drawing and shortcuts | The window must be in front, so nobody else can use the laptop meanwhile |
| B. Through the CUA driver, as Claude does | Built already. Often works in the background | Made for single steps. It lost input in Excel, and dragging is untried |
| C. Build in RustDesk or RDP | Mature | The whole screen, not one window. RustDesk is AGPL. A second program to keep safe |

Claude keeps using the driver. Only control by hand uses A.

## How it works

```
page: Take control
   |  1. asks, signed by this browser's own key
   v
Agentry Sandbox  (passes it on, cannot read it)
   |
   v
Agentry Link:  switch on? window ticked? browser allowed? --> "Allow this browser?" on the laptop
   |  2. yes: window to the front, a border around it, Claude is refused
   v
each click and key: still that window? --> Windows
```

**Taking and giving back**

- One person controls one window at a time. Claude's running step gets one second to end, then it is broken off. Its next one gets: "The person has control. Wait."
- It ends with **Give back**, Esc held for 2 seconds, **Stop sharing**, 2 minutes without use, a lost connection, sign-out, a revoked key, or when the laptop is locked. All pressed keys are let go each time.
- Claude is told that the person changed something, and must read again.

**Mouse**

- Positions are sent as a part of the picture, together with its size. If the window has another size by then, the click is dropped, not guessed.
- Moves may be left out when there are too many. Clicks and keys never are, and they stay in order.

**Keyboard**

- Letters are sent as text, so another keyboard layout, accents and Chinese work. Shortcuts are sent as keys.
- The same keys as for Claude are refused: Windows key, Alt+Tab, Ctrl+Esc, Ctrl+Alt+anything.
- The browser keeps some shortcuts for itself, such as Ctrl+W. In full screen, Chrome and Edge can pass them on.

**What you see on the laptop:** a coloured border around the window, a small bar "Controlled from the page" with **Stop**, and another tray icon.

## Security

### Who may control

All four must be true. The **app** checks them, not the service.

1. **The switch "May be controlled from the page" is on.** It is off at first, and off again after each start of the app.
2. **The window is ticked,** or is a dialog of a ticked one.
3. **You allowed this browser at the laptop.** The first time, the app asks "Allow this browser to control?" and shows a number that must match the one on the page. It holds until **Stop** or a restart, 12 hours at most. An agent cannot press it, because the app never shares its own window.
4. **The request is sealed with that browser's key.** The key is made in the browser and cannot be copied out of it. (Built as a shared secret from both keys, ECDH and AES-GCM, not as a separate signature: who cannot seal does not have the key.) Claude has only an access key, so it cannot sign.

Input is also encrypted between the browser and the app, and numbered. So the service cannot read a password you type, and nobody can add a click or send an old one again.

### What can go wrong

| Danger | What stops it | What remains |
|---|---|---|
| An agent uses control to get around its own limits | It has no allowed browser | An agent with a shell on that laptop can do anything there already. No app can prevent that |
| Somebody has your access key | They can watch ticked windows and act as an agent, as today. They cannot control by hand | Revoke the key. The open view then ends (new) |
| Somebody sits at your open browser | 2 minutes without use end it | They can take control again until you press **Stop**. A passkey closes this (stage 3) |
| Another web site opens our socket | Origin check, `SameSite=Strict`, and the signature | |
| The service is taken over | It cannot sign, read the input or tick a window | It also delivers the page. Changed code there could misuse your browser's key while you control |
| Input lands in another window, such as a pop-up | Before each event the app checks which window is in front and which one is under the mouse | A window that opens in the same few milliseconds. The border and your own mouse are the last help |
| You and the person at the laptop pull at the same mouse | Real input there wins, and blocks the page for 2 seconds | |
| Ctrl stays pressed after a lost connection | All keys are let go at each end | |
| Somebody talks you into allowing them | The question says plainly what they could do | No tool prevents this. Only connect your own computers |
| What you copied leaks by pasting | For an agent, Ctrl+V and a Paste button are refused, unless you turn it on. No clipboard between computers at first | An agent can still paste with a click by position or a menu. You can paste by hand; that is wanted |
| Programs that run as administrator, Windows' own permission question, the lock screen | Not possible, on purpose. The app never runs as administrator | You must be at the laptop for those |
| A flood of messages | At most 4 KB each and 120 a second, then the connection ends | |

### Rules that stay

- Only the laptop ticks windows and turns control on. Never the page, never the service.
- No open port on the laptop or router. From outside only over Tailscale **Serve**, which only your own devices reach. Never **Funnel**, which is open to the whole internet.
- The app notes when control began and ended, and in which window. Never what was typed.

## Order of work

Each stage is useful alone. S, M and L are sizes as in the backlog.

| Stage | What | Size |
|---|---|---|
| **0. Try** | With the screen on: pictures a second, and the time from a click to its picture. `SendInput` in Notepad, Excel and Chrome. Does Windows let us bring the window to the front? Can we tell real input from ours? | S |
| **1. Close today's gaps** | End open views on sign-out and on a revoked key. `Secure` cookie on `https`. Ctrl+V refused for agents unless allowed. **Built 2026-12-24** | S |
| **2. Take control** | All of the above: switch, question at the laptop, signed and encrypted input, mouse, keyboard, border, who wins, Claude waits. **Built 2026-12-24, not yet tried on a real Windows desktop** | L |
| **3. From far away** | "Always allow this browser", only together with a passkey (fingerprint, face or PIN) each time. A list of allowed browsers with **Remove**. Keep the laptop awake while a window is shared | M |
| **4. Comfort** | Copy and paste between the computers, only by a button. 30 pictures a second. Phone and touch. WebRTC, only if stage 0 or real use shows that WebSocket is too slow | M |
| **5. Installer** | Signed, with signed updates, so that Windows does not warn and nobody can swap the app | M |
| **6. Whole screen** | A decision of its own: a second switch, with a warning, off after each start. For you by hand only, not for agents | M |

**Go on after stage 0 only if** a click shows its result within 150 ms on the same network and 250 ms over Tailscale, and the window comes to the front reliably. Those two limits are our own choice. If only the speed fails, WebRTC moves before stage 2. If the front fails, control works only while nobody uses the laptop, and the page must say so.

## Tests

**Automatic**
- Each of the four conditions missing alone: refused. An access key with the right Origin: refused.
- A wrong signature, an old message again, a changed one, one out of order: refused, and the connection ends.
- Another window in front, or under the mouse: the event is dropped.
- Every way to end lets go of all keys, and Claude may work again.
- Claude is refused during control, and must read again after it.
- Sign-out and a revoked key end watching and control within a second.
- After a restart of the app the switch is off and no browser is allowed.

**By hand on Windows:** Notepad, Excel (dragging a chart too), Chrome, a "Save as" dialog. Another keyboard layout. A notification during a click. Real mouse against page mouse. Lock the laptop. Pull the network cable while Ctrl is pressed. From another laptop over Tailscale.

## Open questions for the owner

1. Is "nobody else can use the laptop while I control it" fine? This plan says yes.
2. Must it work when nobody is at the laptop? Stage 2 does, for 12 hours after you allowed it. Longer needs stage 3. After a restart you must be there, because nothing is ticked.
3. Whole screen: wanted at all?

## How sure this is

Read at the source: our code, Chromium's filter, OWASP, the two Microsoft functions, Tailscale Serve, RustDesk, Helix. Only from search results: Quick Assist, CISA (its site refused the download), the passkey rule. Of the paper only the summary. Not tried: anything in stage 0.
