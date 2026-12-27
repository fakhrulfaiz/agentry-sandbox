// What share.mjs needs from Windows.
import { installed, open } from './start-menu.mjs'
import { look, dialogsOf, clipboard, windowsOf } from './windows.mjs'
import { createHands, idleFor } from './hands.mjs'
import { idle, usedSince } from './person.mjs'

export function windowsSide({ electron: { desktopCapturer, shell }, newDriver }) {
  return {
    look, dialogsOf, clipboard, idleFor: () => idle() ?? idleFor(), hands: createHands({ usedSince }), video: true, pictures: true, escape: true,
    driver: (onEnd) => newDriver({ onEnd }),
    apps: { installed: () => installed(shell), windowsOf: ({ dir, exe }) => windowsOf(dir, exe), open: (app) => open(shell, app) },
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
