// What share.mjs needs from Windows.
import { installed, open } from './start-menu.mjs'
import { look, dialogsOf, clipboard, installerTarget, openedBy, windowsOf } from './windows.mjs'
import { createHands, idleFor } from './hands.mjs'
import { idle, usedSince } from './person.mjs'

export function windowsSide({ electron: { desktopCapturer, screen, shell }, newDriver }) {
  return {
    look, dialogsOf, clipboard, idleFor: () => idle() ?? idleFor(), hands: createHands({ usedSince }), video: true, pictures: true, escape: true,
    driver: (onEnd) => newDriver({ onEnd }),
    apps: { installed: () => installed(shell, installerTarget), windowsOf: ({ dir, exe }) => windowsOf(dir, exe), opened: openedBy, open: (app) => open(shell, app) },
    /** The displays of this computer, for the person alone. */
    async displays() {
      const all = screen.getAllDisplays()
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
      return all.flatMap((d, i) => {
        const source = sources.find((s) => s.display_id === String(d.id)) ?? (all.length === 1 ? sources[0] : undefined)
        return source ? [{ display: String(d.id), source: source.id, title: all.length === 1 ? 'Whole screen' : `Display ${i + 1}`, detail: `${d.size.width * d.scaleFactor | 0} × ${d.size.height * d.scaleFactor | 0}${d.id === screen.getPrimaryDisplay().id && all.length > 1 ? ', main' : ''}`, bounds: screen.dipToScreenRect(null, d.bounds) }] : []
      })
    },
    /** Every window that can be shown now. */
    async windows() {
      const found = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: true })
      return found.flatMap((s) => {
        const handle = Number(s.id.split(':')[1])
        const w = look(handle)
        return w.open && w.exe ? [{ handle, pid: w.pid, source: s.id, title: w.title || s.name, app: w.exe, icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.resize({ width: 32 }).toDataURL() : undefined }] : []
      })
    },
  }
}
