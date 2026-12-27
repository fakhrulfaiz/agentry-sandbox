// GNOME 50 and newer: the driver's extension is not safe there (it ended whole sessions), so it is not used. What the
// accessibility of the desktop tells is left: agents read the parts of a window, press them and fill fields. There are no
// pictures, and no keys or mouse.
import { Refused } from '../acting.mjs'
import { isTerminal, plain, programOf } from './desktop.mjs'

/** Parts of the desktop itself. */
const NOT_WINDOWS = /^(?:gnome-shell|xdg-desktop-portal)/

/**
 * The windows, with the same functions as `createDesktop`. The number of a window is only its place among those of its
 * program here, so with two of them it could come to mean the other one. A program is known only while it has one window.
 * @param {{ list: () => Promise<{ window_id: number, pid: number, title: string, app_name: string, width: number, height: number }[]>, program?: (pid: number) => string | null }} deps
 */
export function createLimitedDesktop({ list, program = programOf }) {
  let windows = new Map()
  let several = []
  return {
    async refresh() {
      const found = (await list()).filter((w) => w.width > 0 && w.height > 0 && !NOT_WINDOWS.test(w.app_name))
      const many = new Map()
      for (const w of found) many.set(w.pid, (many.get(w.pid) ?? 0) + 1)
      several = [...new Set(found.filter((w) => many.get(w.pid) > 1 && !isTerminal(w.app_name)).map((w) => plain(program(w.pid) ?? w.app_name)))]
      windows = new Map(found.filter((w) => many.get(w.pid) === 1 && !isTerminal(w.app_name))
        .map((w) => [w.window_id, { open: true, pid: w.pid, exe: program(w.pid), title: plain(w.title), minimized: false, width: w.width, height: w.height, focused: false }]))
    },
    lost() { windows = new Map(); several = [] },
    /** Programs that are not in the list because they have more than one window. */
    several: () => several,
    look: (handle) => windows.get(handle) ?? { open: false, pid: 0, exe: null, title: '', minimized: false, width: 0, height: 0 },
    list: () => [...windows].map(([handle, w]) => ({ handle, pid: w.pid, title: w.title, app: w.exe, focused: false })).filter((w) => w.app),
  }
}

/** Reads the list with a driver of its own, so that it never waits for what an agent does. The driver refuses a second question while it answers one. */
export function windowsOf(driver) {
  let now
  const once = async () => {
    const r = await driver.call('list_windows', {})
    if (r.isError || !Array.isArray(r.structuredContent?.windows)) throw new Error('no list')
    return r.structuredContent.windows
  }
  return () => (now ??= once().catch(once).finally(() => { now = undefined }))
}

/** Says what does work, when something needs keys or the mouse. */
export const createPartsOnly = ({ driver }) => ({
  async call(name, args) {
    const r = await driver.call(name, args)
    if (r.isError && r.structuredContent?.code === 'background_unavailable') throw new Refused('Keys, scrolling and positions do not work on this computer. Press a part, or fill a field, by its number from computer_read.')
    return r
  },
  stop: () => driver.stop(),
})
