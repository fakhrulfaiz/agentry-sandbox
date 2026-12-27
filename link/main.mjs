// Agentry Link: shares windows a person ticks with their Agentry Sandbox, or with Agentry. The sharing itself is
// share.mjs; here are the connection by a code, the tray and the updates.
import * as electron from 'electron'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { serviceAddress } from './address.mjs'
import { link } from './connection.mjs'
import { createKeep } from './keep.mjs'
import { createSharing, STOP_KEYS } from './share.mjs'
import { startUpdate } from './update.mjs'

const { app, Menu, nativeImage, safeStorage, Tray } = electron
const HERE = dirname(fileURLToPath(import.meta.url))

if (!app.requestSingleInstanceLock()) app.quit()
else void app.whenReady().then(run)

async function run() {
  if (process.platform !== 'win32') {
    console.error('Agentry Link works on Windows only.')
    return app.exit(1)
  }
  const keep = createKeep({ dir: app.getPath('userData'), safeStorage })
  const connected = keep.read()
  let now = { shared: 0, watched: false, busy: false, controlled: false, paused: false }
  /** Only in a signed, installed copy. */
  let update

  const plain = nativeImage.createFromPath(join(HERE, 'assets', 'tray.png'))
  const busy = nativeImage.createFromPath(join(HERE, 'assets', 'tray-watched.png'))
  const taken = nativeImage.createFromPath(join(HERE, 'assets', 'tray-controlled.png'))
  const tray = new Tray(plain)
  let drawn = ''
  function drawTray() {
    const next = JSON.stringify([now.shared, now.watched, now.busy, now.controlled, now.paused])
    if (tray.isDestroyed() || next === drawn) return
    drawn = next
    tray.setImage(now.controlled ? taken : now.watched || now.busy ? busy : plain)
    tray.setToolTip(now.paused ? 'Agentry Link: agents are stopped' : now.controlled ? 'Agentry Link: somebody controls a window from the page' : now.busy ? 'Agentry Link: an agent is using a window' : now.watched ? 'Agentry Link: somebody is watching' : now.shared > 0 ? `Agentry Link: ${now.shared} shared` : 'Agentry Link: nothing is shared')
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open', click: () => sharing.show() },
      ...(now.paused ? [{ label: 'Let agents go on', click: () => sharing.pause(false) }] : []),
      { label: 'Stop sharing', enabled: now.shared > 0, click: () => sharing.stop(), accelerator: STOP_KEYS, registerAccelerator: false },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]))
  }

  const sharing = await createSharing({
    electron, WebSocket, keep, driver: { path: join(HERE, 'driver', 'cua-driver.exe'), home: join(app.getPath('userData'), 'driver') },
    removedNote: 'This computer was removed on the page. Connect it again with a new code.',
    async connect(address, code) {
      const where = serviceAddress(address)
      if (where.problem) return where.problem
      const made = await link({ fetch, origin: where.origin, code, name: hostname() })
      if (made.problem) return made.problem
      const next = { origin: where.origin, name: made.name, key: made.key }
      keep.write(next)
      sharing.open(next)
    },
    onLeave: () => keep.forget(),
    onRemoved: () => keep.forget(),
    onChange(next) { now = next; drawTray() },
    update: () => update?.ready(), install: () => update?.install(),
  })
  tray.on('click', () => sharing.show())
  app.on('second-instance', () => sharing.show())
  app.on('window-all-closed', () => {})
  app.on('before-quit', () => sharing.close())
  drawTray()
  if (connected) sharing.open(connected)
  sharing.show()
  update = await startUpdate({ app, busy: () => now.shared > 0 || now.busy, onChange: () => sharing.tell() })
}
