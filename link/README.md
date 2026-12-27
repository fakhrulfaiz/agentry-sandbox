# Agentry Link

A small Windows app that lets agents use windows of your computer, and shows them live, through your [Agentry Sandbox](https://github.com/fakhrulfaiz/agentry-sandbox). You tick the windows; all others stay private. How to use it: `docs/computers.md` in Agentry Sandbox.

## Build

It needs Node 24, and builds on Windows and in WSL:

```sh
npm ci --ignore-scripts --os=win32 --cpu=x64
npm test
npm run build            # downloads the CUA driver, checks it, and makes dist/win-unpacked, a folder that runs as it is
npm run build:installer  # makes dist/Agentry-Link-Setup-<version>.exe
```

The installer needs Windows, or Wine with 32-bit support. electron-builder's image has it:

```sh
npm run driver
docker run --rm --user $(id -u):$(id -g) -e HOME=/tmp/home -e USE_SYSTEM_WINE=true -v "$PWD":/p -w /p electronuserland/builder:wine \
  sh -c 'mkdir -p $HOME && npx electron-builder --win nsis --publish never --config electron-builder.config.mjs'
```

Start `dist/win-unpacked/Agentry Link.exe` from the Windows desktop, not over SSH.

## Signing and releases

Without signing settings a build is unsigned, says so, and never updates itself. With `LINK_RELEASE=1` it fails instead. The settings come from the environment only:

| With | Set |
|---|---|
| A certificate file | `WIN_CSC_LINK` (path or base64 of the `.pfx`), `WIN_CSC_KEY_PASSWORD` |
| Azure Artifact Signing (was Trusted Signing); build on Windows | `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE`, `AZURE_SIGNING_PUBLISHER` (the certificate's subject, such as `CN=Name, O=Name, C=US`) |

To turn signing on:

1. Get one of the two. Public certificate authorities now keep the key on a token or in their cloud, so a `.pfx` for a new certificate is rare; such a service needs its own signing setting in `electron-builder.config.mjs`. Azure gives public certificates only to [organizations in some countries and individuals in the US and Canada](https://learn.microsoft.com/azure/artifact-signing/quickstart).
2. In the repository's settings, make the environment `link-release`, best with yourself as required reviewer. Add as **secrets** `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD`, or `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`; for Azure, add the four `AZURE_SIGNING_*` as **variables**.
   Keep GitHub's **release immutability** off for the repository: the release `link-update` gets new files each time.
3. Set the version in `package.json`, merge to `main`, then push the tag `link-v<version>` or start **Link release** by hand.
4. Install that release by hand once: copies built before cannot update to it. To test updating, release a second, newer version.

Installed apps accept only updates signed by the publisher they were built with. If the publisher name changes, people must install again by hand.

## The code

| | |
|---|---|
| `share.mjs` | Puts the parts together: the window with the list, the connection, the capture. Agentry's desktop app uses it too, with a connection of its own |
| `windows-side.mjs`, `linux/side.mjs` | What `share.mjs` needs from each system |
| `main.mjs` | The program for Windows: the code, the tray, updates |
| `shares.mjs` | Which windows are ticked. It is the wall: nothing else is ever shown |
| `acting.mjs` | What an agent may do in a ticked window: each request is checked here |
| `quiet.mjs` | Waits until the person has not used mouse and keyboard for a second, before something is done with a window in front |
| `driver.mjs`, `scripts/driver.mjs` | The [CUA driver](https://github.com/trycua/cua) that clicks, types and reads, and its fixed version |
| `control.mjs`, `sealed.mjs`, `hands.mjs` | Control by hand from the page: who may, the sealed messages (the page uses the same file), and the real mouse and keyboard |
| `watching.mjs`, `capture/` | The video of a window, while somebody watches |
| `connection.mjs`, `address.mjs`, `keep.mjs` | The connection to the service, and its key |
| `windows.mjs` | What Windows says about a window |
| `update.mjs` | Self-update: when it is on, and what may be installed |
| `ui/` | The window with the list |
| `linux/` | Agentry Link for Linux, in a terminal. It uses `shares.mjs`, `acting.mjs`, `quiet.mjs`, `driver.mjs`, `connection.mjs`, `address.mjs` and `keep.mjs` from here. Its own: `desktop.mjs` (what GNOME says about windows), `limited.mjs` (GNOME 50 and newer, without the extension), `allowed.mjs` (the person's permission for keys), `parts.mjs` (names of parts as on Windows), `picture.mjs`, `screen.mjs` (the whole screen for the person, with `displays.mjs`, `control.mjs`, `sealed.mjs` and `watching.mjs` from here), `capture.py` (GNOME's questions, the video, the mouse and keys), `main.mjs` (the terminal), `build.sh` (the driver's version and checksum, and the `.rpm`) |
