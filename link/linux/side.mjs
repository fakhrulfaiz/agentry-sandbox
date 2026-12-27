// What share.mjs needs from Linux (GNOME), and how to find out what this desktop can do. The terminal app (main.mjs) uses
// the same.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createAllowed } from './allowed.mjs'
import { createDesktop, idleFor, isTerminal } from './desktop.mjs'
import { programs } from './programs.mjs'
import { createStopKey, onStopKey, STOP_KEY } from './stop-key.mjs'
import { createLimitedDesktop, createPartsOnly, windowsOf } from './limited.mjs'

export const CONFIG = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
/** Written by the driver when the person has allowed keys and the mouse. */
export const ALLOWED = join(CONFIG, 'cua-driver', 'libei-persistent.token')
/** The newest GNOME the driver's helper runs in. In 50 it ended whole sessions, so it is not used there. */
export const NEWEST_GNOME = 49
/** Keys GNOME takes for itself with Alt: menus, the box that runs a command, moving and closing up windows. */
const ALT_KEYS = new Set(['space', 'f1', 'f2', 'f6', 'f7', 'f8', 'f9', 'f10'])
// The driver's drawn cursor is a window over the whole screen on X11, and once took the person's mouse and keyboard on
// some computers (OpenMausBot issue 345).
export const DRIVER_ARGS = ['--no-overlay']

export const leaves = (key, modifiers) => modifiers.includes('alt') && ALT_KEYS.has(key)
/** Linux does not say which window opened another, so nothing is shared by itself, as dialogs are on Windows. */
export const otherWindows = (desktop, shared, id) => {
  const of = shared.find((w) => w.id === id)
  const mine = new Set(shared.map((w) => w.handle))
  return desktop.list().filter((w) => of && w.title && !mine.has(w.handle)).map((w) => ({ id: `other-${w.handle}`, title: '', shared: false }))
}

/**
 * What can be done with the windows of this desktop.
 * @param {(onEnd: () => void) => any} newDriver
 * @returns {Promise<{ desktop?: any, limited?: boolean, gnome?: number, problem?: 'no-desktop' | 'not-gnome' | 'no-helper' }>}
 */
export async function findDesktop(newDriver) {
  if (!process.env.DBUS_SESSION_BUS_ADDRESS || !(process.env.WAYLAND_DISPLAY || process.env.DISPLAY)) return { problem: 'no-desktop' }
  const desktop = createDesktop()
  if (await desktop.helper()) return { desktop, limited: false }
  let gnome
  try { gnome = Number(/(\d+)/.exec(execFileSync('gnome-shell', ['--version'], { encoding: 'utf8' }))?.[1]) } catch { /* not GNOME */ }
  if (!gnome) return { problem: 'not-gnome' }
  if (gnome > NEWEST_GNOME) return { desktop: createLimitedDesktop({ list: windowsOf(newDriver(() => {})) }), limited: true, gnome }
  return { problem: 'no-helper', gnome }
}

const PROBLEMS = {
  'no-desktop': 'There is no desktop here whose windows could be shared.',
  'not-gnome': 'On Linux, windows can be shared from the GNOME desktop only.',
  'no-helper': 'GNOME does not run the helper that names your windows yet. Set it up in Settings, This computer, then log out and in once.',
}
const ASK = 'Keys and the mouse are not allowed on that computer yet. Ask the person to press "Allow keys and the mouse" in the list of shared windows. Until then use part numbers: clicking a part and typing into a field work.'

/** For share.mjs. */
export async function linuxSide({ newDriver, home }) {
  process.env.CUA_DRIVER_RS_ENABLE_WAYLAND = '1'
  mkdirSync(home, { recursive: true })
  const driver = (onEnd) => newDriver({ args: DRIVER_ARGS, onEnd })
  const { desktop, limited, problem } = await findDesktop(driver)
  if (problem) return { problem: PROBLEMS[problem] }
  const allowed = () => existsSync(ALLOWED)
  let plain
  let asking = false
  const refresh = () => desktop.refresh().catch(() => { desktop.lost() })
  return {
    look: desktop.look, refresh, idleFor, leaves, limited, pictures: !limited, mayFront: !limited,
    apps: programs(() => desktop),
    // Linux does not say when the clipboard changes, so what an agent copied cannot be told from what the person did.
    clipboard: () => undefined,
    dialogs: (shared, id) => otherWindows(desktop, shared, id),
    driver(onEnd) {
      plain = driver(onEnd)
      const mine = createAllowed({ driver: plain, allowed, ask: ASK, busy: () => asking })
      return limited ? createPartsOnly({ driver: mine }) : mine
    },
    async windows() {
      await refresh()
      return desktop.list().filter((w) => w.title && !isTerminal(w.app)).map(({ handle, pid, title, app }) => ({ handle, pid, source: '', title, app }))
    },
    stopKey: { ...createStopKey(), keys: STOP_KEY, heard: onStopKey },
    keys: () => (limited ? undefined : allowed()),
    /** Makes GNOME ask now, while the person is here, and not in the middle of an agent's work. @returns words when it did not work. */
    async allowKeys() {
      if (limited || asking || allowed()) return ''
      await refresh()
      const w = desktop.list().find((x) => x.focused && x.pid === process.pid)
      if (!w) return 'Click this window first, then try again.'
      asking = true
      await plain.call('press_key', { pid: w.pid, window_id: w.handle, key: 'shift', delivery_mode: 'foreground' }).catch(() => {})
      asking = false
      if (allowed()) return ''
      plain.stop()
      return 'Not allowed. In the question of GNOME, turn on "Allow Remote Interaction", then press Share.'
    },
  }
}
