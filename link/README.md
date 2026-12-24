# Agentry Link

A small Windows app that lets agents use windows of your computer, and shows them live, through your [Agentry Sandbox](https://github.com/fakhrulfaiz/agentry-sandbox). You tick the windows; all others stay private. How to use it: `docs/computers.md` in Agentry Sandbox.

## Build

It needs Node 24, and builds on Windows and in WSL:

```sh
npm ci --ignore-scripts --os=win32 --cpu=x64
npm test
npm run build          # downloads the CUA driver, checks it, and makes dist/win-unpacked, a folder that runs as it is
```

Start `dist/win-unpacked/Agentry Link.exe` from the Windows desktop, not over SSH.

## The code

| | |
|---|---|
| `main.mjs` | Puts the parts together: window, tray, capture |
| `shares.mjs` | Which windows are ticked. It is the wall: nothing else is ever shown |
| `acting.mjs` | What an agent may do in a ticked window: each request is checked here |
| `driver.mjs`, `scripts/driver.mjs` | The [CUA driver](https://github.com/trycua/cua) that clicks, types and reads, and its fixed version |
| `watching.mjs`, `capture/` | The video of a window, while somebody watches |
| `connection.mjs`, `address.mjs`, `keep.mjs` | The connection to the service, and its key |
| `windows.mjs` | What Windows says about a window |
| `ui/` | The window with the list |
