// The live picture of shared windows, while somebody watches. Each has one capture.py, which asks GNOME for the window;
// ending that program ends the capture. GNOME's question is never repeated by itself: after a no, a window has no live
// picture until the person does something (types v, or shares it again).
import { spawn as startProgram } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HELPER = fileURLToPath(new URL('./capture.py', import.meta.url))
/** A question nobody answers is closed, and counts as a no. */
const ANSWER_MS = 120_000
/** A question the page withdrew is not asked again right away, so that reloading the page cannot bring up one after the other. */
const QUIET_MS = 30_000
const MAX_MESSAGE = 8 * 1024 * 1024
const HEAD_BYTES = 9

/** The scales a screen can have: the picture is in its pixels, the size of a window in the smaller ones of the desktop. */
const SCALES = [1, 1.25, 4 / 3, 1.5, 5 / 3, 1.75, 2, 2.5, 3]
/** What may be left of the shadow around the window in the picture, the same in width and height, or nearly. */
const SHADOW = 60

/**
 * Whether the picture GNOME gave is clearly not of the shared window. GNOME does not say which window was picked, so only
 * the size can be compared: a window of about the same size passes.
 */
export function clearlyOther([width, height], window) {
  if (!window.width || !window.height) return false
  return !SCALES.some((scale) => {
    const x = width / scale - window.width
    const y = height / scale - window.height
    return x >= -8 && y >= -8 && x <= SHADOW && y <= SHADOW && Math.abs(x - y) <= 30
  })
}

/** Cuts what capture.py writes into messages: a letter, 4 bytes of length, the data. */
export function reader(heard) {
  let waiting = Buffer.alloc(0)
  return (data) => {
    waiting = waiting.length > 0 ? Buffer.concat([waiting, data]) : data
    while (waiting.length >= 5) {
      const length = waiting.readUInt32BE(1)
      if (length > MAX_MESSAGE) throw new Error('too long')
      if (waiting.length < 5 + length) return
      const message = waiting.subarray(5, 5 + length)
      const kind = String.fromCharCode(waiting[0])
      waiting = waiting.subarray(5 + length)
      heard(kind, message)
    }
  }
}

/**
 * @param {{
 *   window(id: string): { title: string, width: number, height: number, minimized: boolean, alone: boolean } | undefined,
 *   say(m: object): void, picture(data: Buffer): boolean | void, note(text: string): void,
 *   busy?(): boolean, spawn?: typeof startProgram, answerMs?: number, quietMs?: number,
 * }} o `window`: a shared window as it is now; `alone`: its program has no other window. `busy`: an agent is acting, so no
 * question yet, or its keys could answer it.
 */
export function createLive({ window, say, picture, note, busy = () => false, spawn = startProgram, answerMs = ANSWER_MS, quietMs = QUIET_MS }) {
  /** @type {Map<string, { child?: any, answered?: boolean, sized?: boolean, timer?: any, title?: string, minimized?: boolean }>} */
  const watched = new Map()
  /** Windows GNOME's question was answered with no for. */
  const refused = new Set()
  /** What GNOME gave so as not to ask again, only while the window stays shared. */
  const tokens = new Map()
  const quiet = new Map()
  let paused = false
  let later

  const none = (id) => say({ type: 'gone', window: id })
  const asking = () => [...watched.values()].some((w) => w.child && !w.answered)

  function end(id) {
    const w = watched.get(id)
    if (!w?.child) return
    clearTimeout(w.timer)
    const { child } = w
    if (!w.answered) quiet.set(id, Date.now() + quietMs)
    w.child = undefined
    child.kill('SIGKILL')
  }

  /** Starts what is watched and not running, one question of GNOME at a time. */
  function next() {
    clearTimeout(later)
    if (paused) return
    for (const [id, w] of watched) {
      if (w.child || refused.has(id)) continue
      const now = window(id)
      if (!now || now.minimized) continue
      if (asking()) return
      const wait = Math.max((quiet.get(id) ?? 0) - Date.now(), busy() ? 500 : 0)
      if (wait > 0) {
        later = setTimeout(next, wait)
        return
      }
      start(id, w, now)
    }
  }

  function no(id, why) {
    refused.add(id)
    tokens.delete(id)
    end(id)
    quiet.delete(id)
    none(id)
    if (why) note(`${why} Type v to be asked again.`)
    next()
  }

  function start(id, w, now) {
    // With two windows of one program GNOME could give the other one without asking.
    const token = now.alone ? tokens.get(id) : undefined
    const name = `"${now.title.slice(0, 60)}"`
    note(token ? `Somebody watches ${name}.` : `Somebody wants to watch ${name}. GNOME asks which window: pick that one.`)
    const child = spawn('/usr/bin/python3', ['-I', HELPER], { stdio: ['pipe', 'pipe', 'ignore'] })
    Object.assign(w, { child, answered: false, sized: false, title: name, minimized: false })
    w.timer = setTimeout(() => no(id, `GNOME's question about ${name} was not answered.`), answerMs)
    const mine = () => watched.get(id) === w && w.child === child
    const read = reader((kind, data) => {
      if (!mine()) return
      if (kind === 'P') {
        if (!w.sized || data.length <= HEAD_BYTES) return
        // A picture that is left out breaks the ones after it, until the next whole one.
        if (picture(Buffer.concat([Buffer.from(id, 'latin1'), data])) === false) child.stdin.write('whole\n')
        return
      }
      const m = JSON.parse(data.toString('utf8'))
      if (kind === 'S') {
        clearTimeout(w.timer)
        w.answered = true
        if (m.token) tokens.set(id, m.token)
        next()
      } else if (kind === 'V') {
        const shared = window(id)
        // Only the first size is compared: a window that is resized changes before this program has looked again.
        if (!w.sized && (!shared || clearlyOther(m.original, shared))) return no(id, `That is not ${name}, so nothing is shown.`)
        w.sized = true
        say({ type: 'video', window: id, codec: m.codec, width: m.width, height: m.height })
      } else if (kind === 'E') {
        no(id, m.refused ? `Nothing of ${name} is shown: ${m.why}` : `${name} has no live picture. ${m.why}`)
      }
    })
    child.stdout.on('data', (data) => {
      try { read(data) } catch { if (mine()) no(id, `${name} has no live picture.`) }
    })
    child.stdin.on('error', () => {})
    const gone = () => { if (mine()) no(id, `${name} has no live picture. The capture ended.`) }
    child.on('error', gone)
    child.on('close', gone)
    child.stdin.write(`${JSON.stringify({ token: token ?? '' })}\n`)
  }

  function forget(id) {
    const w = watched.get(id)
    if (!w) return
    end(id)
    watched.delete(id)
    if (w.sized) note(`Nobody watches ${w.title} now.`)
  }
  function unwatch(id) {
    forget(id)
    next()
  }

  return {
    watch(id) {
      if (!watched.has(id)) watched.set(id, {})
      this.whole(id)
    },
    whole(id) {
      const w = watched.get(id)
      if (!w) return
      if (paused || refused.has(id) || window(id)?.minimized) return none(id)
      // A viewer who comes now gets the size from the service, so only a whole picture is needed.
      if (w.child) {
        if (w.sized) w.child.stdin.write('whole\n')
        return
      }
      next()
    },
    unwatch,
    /** The shares changed. @param {{ id: string, minimized: boolean }[]} shown */
    update(shown) {
      for (const map of [refused, tokens, quiet]) for (const id of [...map.keys()]) if (!shown.some((s) => s.id === id)) map.delete(id)
      for (const [id, w] of [...watched]) {
        const s = shown.find((x) => x.id === id)
        if (!s) unwatch(id)
        else if (w.child && w.minimized !== s.minimized) {
          w.minimized = s.minimized
          // The capture stays, so that GNOME is not asked again; the page needs the size anew.
          if (!s.minimized) w.child.stdin.write('again\n')
        }
      }
      next()
    },
    /** While agents are stopped, nothing is captured. */
    pause(on) {
      paused = on
      if (!on) return next()
      for (const id of watched.keys()) {
        end(id)
        none(id)
      }
    },
    /** The person asks to be asked again. */
    retry() {
      refused.clear()
      quiet.clear()
      next()
    },
    refused: () => refused.size > 0,
    asking,
    /** Ends every capture: stop sharing, a lost connection, or the end of the program. */
    clear() {
      clearTimeout(later)
      // Without `next`: nothing may start while all of it ends.
      for (const id of [...watched.keys()]) forget(id)
    },
  }
}
