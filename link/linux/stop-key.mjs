// A key that stops agents at once on Linux. No program may watch the keys of others there, and that is good, so GNOME does
// it: a shortcut of the person, seen and changed in GNOME's Settings (Keyboard, Custom Shortcuts). It only touches a file
// in the person's own runtime folder; Agentry Link and Agentry's desktop app watch the folder.
import { execFile } from 'node:child_process'
import { mkdirSync, watch } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const LISTS = 'org.gnome.settings-daemon.plugins.media-keys'
const PLACE = '/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/agentry-stop/'
const OURS = `${LISTS}.custom-keybinding:${PLACE}`
/** GNOME uses Escape with Super, Alt and most pairs of them itself; this one is free. */
const KEYS = '<Control><Super>Escape'
const FOLDER = 'agentry-stop'
/** One press can tell of itself more than once. */
const SAME_MS = 300

/** `<Control><Super>Escape` as people say it. */
export const inWords = (keys) => [...keys.matchAll(/<([^>]+)>|([^<>]+)$/g)].map(([, modifier, key]) => modifier ?? key)
  .map((name) => ({ Escape: 'Esc', Control: 'Ctrl', Primary: 'Ctrl' }[name] ?? (name.length === 1 ? name.toUpperCase() : name))).join('+')
export const STOP_KEY = inWords(KEYS)

const plainText = (printed) => /^(['"])(.*)\1$/s.exec(printed.trim())?.[2] ?? ''

/** @param {{ gsettings?: (...args: string[]) => Promise<string> }} [deps] */
export function createStopKey({ gsettings = async (...args) => (await run('gsettings', args, { timeout: 5_000 })).stdout } = {}) {
  const places = async () => [...(await gsettings('get', LISTS, 'custom-keybindings')).matchAll(/'([^']*)'/g)].map((m) => m[1])
  const write = (all) => gsettings('set', LISTS, 'custom-keybindings', `[${all.map((p) => `'${p}'`).join(', ')}]`)
  return {
    /** The keys in words, '' when there are none yet, undefined where GNOME does not do this. */
    async state() {
      try {
        return (await places()).includes(PLACE) ? inWords(plainText(await gsettings('get', OURS, 'binding'))) : ''
      } catch { return undefined }
    },
    async add() {
      const now = await places()
      await gsettings('set', OURS, 'name', 'Stop agents')
      await gsettings('set', OURS, 'command', `sh -c 'touch "$XDG_RUNTIME_DIR/${FOLDER}/now"'`)
      await gsettings('set', OURS, 'binding', KEYS)
      if (!now.includes(PLACE)) await write([...now, PLACE])
    },
    async remove() {
      const now = await places()
      if (!now.includes(PLACE)) return
      await write(now.filter((p) => p !== PLACE))
      await gsettings('reset-recursively', OURS)
    },
  }
}

/** Calls `stop` when the person presses the key. @returns {() => void} ends it */
export function onStopKey(stop, runtime = process.env.XDG_RUNTIME_DIR) {
  if (!runtime) return () => {}
  const folder = join(runtime, FOLDER)
  let last = -Infinity
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const watching = watch(folder, () => {
      if (Date.now() - last < SAME_MS) return
      last = Date.now()
      stop()
    })
    watching.on('error', () => {})
    return () => watching.close()
  } catch (error) {
    console.error('The key that stops agents does not work:', error?.message)
    return () => {}
  }
}
