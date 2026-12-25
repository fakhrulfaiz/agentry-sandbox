// What share.mjs needs from Windows.
import { look, dialogsOf, clipboard } from './windows.mjs'
import { createHands, idleFor } from './hands.mjs'

export function windowsSide({ electron: { desktopCapturer }, newDriver }) {
  return {
    look, dialogsOf, clipboard, idleFor, hands: createHands(), video: true, pictures: true, escape: true,
    driver: (onEnd) => newDriver({ onEnd }),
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
