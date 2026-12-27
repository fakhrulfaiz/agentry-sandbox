// The programs of the menu of Linux, by their `.desktop` files, and which windows belong to one. GNOME does not say that,
// so it is read from the process: its program, the menu entry that started it, or its Flatpak.
import { spawn } from 'node:child_process'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { never } from '../apps.mjs'
import { isTerminal } from './desktop.mjs'

const KEEP_MS = 60_000
const read = (path) => { try { return readFileSync(path, 'utf8') } catch { return '' } }

/** @param {string} text @returns {import('../apps.mjs').App & { flatpak?: string } | undefined} */
export function entry(from, text, { find = programPath } = {}) {
  const main = /^\[Desktop Entry\]\r?\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text)?.[1] ?? ''
  const get = (key) => new RegExp(`^${key}\\s*=\\s*(.*)$`, 'm').exec(main)?.[1].trim()
  const on = (key) => get(key) === 'true'
  const name = get('Name')
  const words = [...(get('Exec') ?? '').matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => m[1] ?? m[2])
  // `env A=b program`
  while (words[0] === 'env' || /^\w+=/.test(words[0] ?? '')) words.shift()
  if (!name || !words[0] || get('Type') !== 'Application' || on('NoDisplay') || on('Hidden') || on('Terminal')) return undefined
  const flatpak = basename(words[0]) === 'flatpak' ? words.find((w, i) => i > 1 && !w.startsWith('-')) : undefined
  const exe = flatpak ? words.find((w) => w.startsWith('--command='))?.slice(10) || flatpak.split('.').at(-1) : basename(find(words[0]) ?? words[0])
  return isTerminal(exe) ? undefined : { name, exe: basename(exe), dir: flatpak ?? '', from, ...(flatpak ? { flatpak } : {}) }
}
function programPath(program) {
  for (const dir of program.startsWith('/') ? [''] : (process.env.PATH ?? '').split(delimiter)) try { return realpathSync(join(dir, program)) } catch { /* not in this one */ }
  return undefined
}

let last = { at: 0, apps: [] }
export function installed() {
  if (Date.now() - last.at < KEEP_MS) return last.apps
  const own = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
  const dirs = [own, ...(process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(delimiter), join(own, 'flatpak/exports/share'), '/var/lib/flatpak/exports/share']
  // The first of a name wins, also when it only hides the others.
  const files = new Map()
  for (const dir of new Set(dirs)) {
    let names = []
    try { names = readdirSync(join(dir, 'applications')) } catch { /* none */ }
    for (const f of names) if (f.endsWith('.desktop') && !files.has(f)) files.set(f, join(dir, 'applications', f))
  }
  last = { at: Date.now(), apps: [...files.values()].flatMap((path) => entry(path, read(path)) ?? []) }
  return last.apps
}

/** Whether a process belongs to a program. */
export function belongs(app, pid, exe, from = read) {
  if (app.flatpak) return from(`/proc/${pid}/cgroup`).includes(`app-flatpak-${app.flatpak}-`)
  return exe === app.exe || from(`/proc/${pid}/environ`).split('\0').some((v) => v.startsWith('GIO_LAUNCHED_DESKTOP_FILE=') && basename(v.slice(26)) === basename(app.from))
}

/** For apps.mjs. @param {() => { list(): { handle: number, pid: number, title: string, app: string }[] }} desktop */
export const programs = (desktop) => ({
  installed: async () => installed(),
  // A program can start another one, such as a terminal, and that is not the one the person said yes to.
  windowsOf: (app) => desktop().list().filter((w) => w.title && !isTerminal(w.app) && (w.app === app.exe || !never(w.app)) && belongs(app, w.pid, w.app)).map((w) => w.handle),
  open: ({ from }) => new Promise((done) => {
    const p = spawn('gio', ['launch', from], { stdio: 'ignore', detached: true })
    p.on('error', (error) => done(error.message))
    p.on('exit', (code) => done(code ? 'its menu entry does not work.' : ''))
    p.unref()
  }),
})
