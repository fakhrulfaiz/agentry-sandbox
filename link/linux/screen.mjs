// The whole screen of a Linux computer, for the person alone, as on Windows: seen and controlled in a browser they allow
// here (displays.mjs, control.mjs, watching.mjs are the same). GNOME asks once, when it is shared, which screen, and whether
// the mouse and keyboard come with it; its own mark in the top bar shows it, with Stop. One capture.py holds that answer.
import { spawn as startProgram } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createControl } from '../control.mjs'
import { createDisplays } from '../displays.mjs'
import { makeKey } from '../sealed.mjs'
import { createWatching } from '../watching.mjs'
import { reader } from './live.mjs'

const HELPER = fileURLToPath(new URL('./capture.py', import.meta.url))
const ANSWER_MS = 120_000
const HEAD_BYTES = 9
const SCREEN = 'screen'
/** Left, middle, right, as the kernel numbers them. */
const BUTTONS = [272, 274, 273]
/** Names of keys as X11 numbers them, which GNOME wants. */
const HELD = { ctrl: 0xffe3, shift: 0xffe1, alt: 0xffe9 }
const KEYS = { return: 0xff0d, escape: 0xff1b, tab: 0xff09, space: 0x20, backspace: 0xff08, delete: 0xffff, up: 0xff52, down: 0xff54, left: 0xff51, right: 0xff53, home: 0xff50, end: 0xff57, pageup: 0xff55, pagedown: 0xff56 }
/** A letter: Latin ones have their own number, all others are Unicode with a mark. */
const letter = (c) => { const n = c.codePointAt(0); return n < 0x100 ? n : 0x1000000 + n }
const keyOf = (name) => KEYS[name] ?? (/^f\d+$/.test(name) ? 0xffbd + Number(name.slice(1)) : letter(name))

/** The mouse and keyboard, as control.mjs wants them. `write` sends one thing to do. */
export function createHands(write) {
  const down = []
  const buttons = []
  let used = false
  const press = (key, on) => write(['key', key, on])
  const hold = (modifiers) => { for (const m of modifiers) { down.push(HELD[m]); press(HELD[m], true) } }
  const free = () => { for (const key of down.splice(0).reverse()) press(key, false) }
  return {
    /** The person at this computer used it. */
    heard() { used = true },
    start() { used = false },
    person() { const was = used; used = false; return was },
    // It is the whole screen, so every place on it is right, and whatever is in front gets the keys.
    under: () => true,
    front: () => true,
    move: ({ x, y }) => write(['move', x, y]),
    down(button, modifiers) {
      hold(modifiers)
      buttons.push(BUTTONS[button])
      write(['button', BUTTONS[button], true])
    },
    wheel(dx, dy, modifiers) {
      hold(modifiers)
      write(['wheel', dx, dy])
      free()
    },
    text(text) { for (const c of text) { press(letter(c), true); press(letter(c), false) } },
    key(name, modifiers) {
      hold(modifiers)
      press(keyOf(name), true)
      press(keyOf(name), false)
      free()
    },
    letGo() {
      for (const b of buttons.splice(0)) write(['button', b, false])
      free()
    },
  }
}

/**
 * @param {{
 *   say(m: object): void, picture(data: Buffer): boolean | void, note(text: string): void, onChange(): void,
 *   ask(question: { number: string, signal: AbortSignal }): Promise<boolean>, hold(on: boolean): Promise<void>,
 *   spawn?: typeof startProgram, answerMs?: number,
 * }} o `ask`: the person at this computer says whether that browser may see it. `hold` makes agents wait.
 */
export function createScreen({ say, picture, note, onChange, ask, hold, spawn = startProgram, answerMs = ANSWER_MS }) {
  /** The program that has GNOME's answer: { child, hands, width, height }. */
  let running
  let asking
  const send = (line) => running?.child.stdin.write(`${line}\n`)
  const hands = createHands((what) => send(JSON.stringify(what)))
  const displays = createDisplays({ onChange: changed })
  const watching = createWatching({
    source: (id) => (displays.has(id) && control.sees(id) ? SCREEN : undefined),
    start: () => { running.sized = false; send('on') },
    end: () => send('off'),
    whole: () => send('whole'),
    gone: (window) => say({ type: 'gone', window }),
    onChange: () => {},
  })
  const control = createControl({
    key: makeKey(), on: () => running?.hands === true, target: displays.target, hands, hold, keyOf: displays.keyOf,
    // Somebody who controls the screen could press y here for the next one.
    ask: async (question) => (control.now() ? false : ask(question)),
    onSee(id) { if (control.sees(id)) watching.watch(id); else watching.unwatch(id) },
    say: (view, data) => say({ type: 'control', view, data: JSON.stringify(data) }),
    end: (view) => say({ type: 'control-end', view }),
    onChange(now) {
      send(now ? 'hands' : 'no hands')
      note(now ? 'A browser you allowed controls this screen. Move your mouse to stop it for a moment, or type w to end it.' : 'Control of this screen ended.')
    },
  })
  const id = () => displays.list()[0]?.id

  function changed() {
    if (running && displays.list().length === 0) {
      const { child } = running
      running = undefined
      child.kill('SIGKILL')
    }
    onChange()
  }
  function stop() {
    asking?.('')
    const was = id()
    if (was === undefined) return false
    control.stop()
    watching.unwatch(was)
    displays.stop()
    return true
  }
  /** Makes GNOME ask, and shares what the person picks. @returns words when nothing is shared. */
  function share() {
    if (running || asking) return Promise.resolve('')
    const child = spawn('/usr/bin/python3', ['-I', HELPER], { stdio: ['pipe', 'pipe', 'ignore'] })
    return new Promise((done) => {
      const timer = setTimeout(() => asking?.('The question of GNOME was not answered.'), answerMs)
      const answered = (why) => {
        clearTimeout(timer)
        asking = undefined
        if (why !== undefined) child.kill('SIGKILL')
        done(why ?? '')
      }
      asking = answered
      const mine = () => running?.child === child
      const gone = (why) => {
        if (asking === answered) return answered(why)
        if (!mine()) return
        note(`Your screen is not shared any more. ${why}`)
        stop()
      }
      const read = reader((kind, data) => {
        if (kind === 'P') {
          if (!mine() || !running.sized || data.length <= HEAD_BYTES) return
          const sealed = displays.seal(id(), data.subarray(HEAD_BYTES))
          // A picture that is left out breaks the ones after it, until the next whole one.
          if (picture(Buffer.concat([Buffer.from(id(), 'latin1'), data.subarray(0, HEAD_BYTES), sealed])) === false) send('whole')
          return
        }
        if (kind === 'U') return hands.heard()
        const m = JSON.parse(data.toString('utf8'))
        if (kind === 'E') return gone(m.why)
        if (kind === 'S' && asking === answered) {
          running = { child, hands: m.hands === true, sized: false }
          displays.tick({ display: SCREEN, source: SCREEN, title: 'Whole screen', bounds: { x: 0, y: 0, width: m.width, height: m.height } })
          answered()
        } else if (kind === 'V' && mine()) {
          running.sized = true
          say({ type: 'video', window: id(), codec: m.codec, width: m.width, height: m.height })
        }
      })
      child.stdout.on('data', (data) => {
        try { read(data) } catch { gone('The capture did not work.') }
      })
      child.stdin.on('error', () => {})
      child.on('error', () => gone('It needs python3 with GStreamer and PipeWire.'))
      child.on('close', () => gone('The capture ended.'))
      child.stdin.write('{"screen": true}\n')
    })
  }

  return {
    share, stop,
    has: displays.has,
    list: () => displays.list().map(({ id: one, title }) => ({ id: one, title })),
    /** Whether the person let GNOME give the mouse and keyboard too; undefined while no screen is shared. */
    hands: () => running?.hands,
    asking: () => asking !== undefined,
    watched: () => watching.ids().length > 0,
    watch: watching.watch.bind(watching), unwatch: watching.unwatch.bind(watching), whole: watching.whole,
    /** A message of the page about control. A window cannot be controlled by hand here, only the screen. */
    heard(view, window, data) {
      if (displays.has(window)) return control.heard(view, window, data)
      say({ type: 'control', view, data: JSON.stringify({ t: 'no', why: displays.list().length > 0 ? 'screen' : 'closed' }) })
      say({ type: 'control-end', view })
    },
    gone: control.gone,
    /** The connection is lost: whoever watched has to ask again. */
    clear() { watching.clear(); control.clear() },
    /** After an hour in which nobody watched, it is not shared any more. */
    tend() {
      const now = displays.target(id())
      if (now) displays.refresh(watching.ids(), [{ display: SCREEN, source: SCREEN, bounds: now.screen }])
    },
  }
}
