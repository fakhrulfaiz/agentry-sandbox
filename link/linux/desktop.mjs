// What GNOME says about the windows, through the small helper of the CUA driver (`winrects@cua`) that runs in it. A window
// cannot be asked directly here, as on Windows: the list is read again before each use.
import { execFile } from 'node:child_process'
import { readFileSync, readlinkSync } from 'node:fs'
import { basename } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const HELPER = ['call', '--session', '--timeout', '5', '-d', 'org.cua.WinRects', '-o', '/org/cua/WinRects', '-m']
/** In a terminal an agent could type any command, also one that shares more windows. */
const TERMINALS = new Set(['ptyxis', 'gnome-terminal-server', 'kgx', 'gnome-console', 'konsole', 'kitty', 'alacritty', 'foot', 'footclient', 'wezterm-gui', 'ghostty', 'xterm', 'tilix', 'terminator', 'xfce4-terminal', 'blackbox', 'rio', 'warp', 'terminology', 'urxvt', 'st'])

/** The text of the one string that `gdbus` prints, such as `('it\'s',)`. */
export function unquote(printed) {
  const [, quote, text] = /^\((['"])([\s\S]*)\1,\)\s*$/.exec(printed) ?? []
  if (quote === undefined) throw new Error('not one string')
  const names = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', a: '\x07' }
  return text.replace(/\\(?:u([0-9a-f]{4})|U([0-9a-f]{8})|([\s\S]))/g, (_, u, U, c) => (c === undefined ? String.fromCodePoint(parseInt(u ?? U, 16)) : names[c] ?? c))
}
export const plain = (text) => String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim()

export function programOf(pid) {
  try { return basename(readlinkSync(`/proc/${pid}/exe`)).replace(/ \(deleted\)$/, '') } catch { /* a sandboxed app */ }
  try { return readFileSync(`/proc/${pid}/comm`, 'utf8').trim() } catch { return null }
}

/** Milliseconds since the last key, click or movement on this computer, from anybody. GNOME counts them for its screen saver. */
export async function idleFor(ask = () => run('gdbus', ['call', '--session', '--timeout', '2', '-d', 'org.gnome.Mutter.IdleMonitor', '-o', '/org/gnome/Mutter/IdleMonitor/Core', '-m', 'org.gnome.Mutter.IdleMonitor.GetIdletime'])) {
  try {
    const [, ms] = /^\(uint64 (\d+),\)/.exec((await ask()).stdout) ?? []
    return ms === undefined ? undefined : Number(ms)
  } catch { return undefined }
}

export const isTerminal = (program) => TERMINALS.has(program) || /terminal|console/i.test(program)

/** @param {{ call?: (method: string) => Promise<string>, program?: (pid: number) => string | null }} [deps] */
export function createDesktop({ call = async (method) => (await run('gdbus', [...HELPER, `org.cua.WinRects.${method}`], { maxBuffer: 8 * 1024 * 1024 })).stdout, program = programOf } = {}) {
  /** @type {Map<number, import('../shares.mjs').Look>} */
  let windows = new Map()
  return {
    /** The version of the helper, or undefined when it does not run. */
    async helper() {
      try { return Number(/\d+(?=,\))/.exec(await call('GetVersion'))?.[0]) || undefined } catch { return undefined }
    },
    async refresh() {
      const found = JSON.parse(unquote(await call('GetRects')))
      windows = new Map(found.map((w) => [w.id, { open: true, pid: w.pid, exe: program(w.pid), title: plain(w.title), minimized: w.minimized === true, width: w.w, height: w.h, focused: w.focused === true }]))
    },
    /** The helper does not answer: then no window is known, so nothing can be used. */
    lost() { windows = new Map() },
    look: (handle) => windows.get(handle) ?? { open: false, pid: 0, exe: null, title: '', minimized: false, width: 0, height: 0 },
    list: () => [...windows].map(([handle, w]) => ({ handle, pid: w.pid, title: w.title, app: w.exe, focused: w.focused })).filter((w) => w.app),
  }
}
