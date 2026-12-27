// What the person does with the mouse and keyboard of this computer, as Windows tells it (raw input): which device an
// input came from, and none for one that a program made. Escape twice by their own hand stops agents, who press Escape
// themselves. And an agent waits while the person is busy. Nothing is held up or taken away, so the window in front still
// gets every key. Of the keys only Escape is told from the others, and only while somebody listens.
const WITHIN_MS = 500
const ESCAPE = 0x1b
const WM_INPUT = 0x00ff
/** Also while another program is in front. */
const FROM_ANYWHERE = 0x0100
const REMOVE = 0x0001
const HEADER = 24
const READ = 0x10000003
const KEYBOARD = 1
const MOUSE = 0
/** Some mice send a step there and back about every second while nobody touches them. That is not the person. */
const TREMBLE = 3
const STILL_MS = 300

/** Two presses, each let go before the next, with no other key in between. */
export function createTwice({ run, within = WITHIN_MS, clock = Date.now }) {
  let first = -Infinity
  let down = false
  return ({ key, up }) => {
    if (key !== ESCAPE) {
      if (!up) first = -Infinity
      return
    }
    if (up) { down = false; return }
    // A key that is held down says so again and again.
    if (down) return
    down = true
    const again = clock() - first <= within
    first = again ? -Infinity : clock()
    if (again) run()
  }
}

/** What a RAWINPUT says. `real`: it came from a mouse or keyboard, not from a program. */
export function readInput(raw) {
  const kind = raw.readUInt32LE(0)
  const real = raw.readBigUInt64LE(8) !== 0n
  if (kind === KEYBOARD) return { real, key: raw.readUInt16LE(HEADER + 6), up: (raw.readUInt16LE(HEADER + 2) & 1) === 1 }
  if (kind !== MOUSE) return undefined
  return { real, placed: (raw.readUInt16LE(HEADER) & 1) === 1, buttons: raw.readUInt16LE(HEADER + 4), dx: raw.readInt32LE(HEADER + 12), dy: raw.readInt32LE(HEADER + 16) }
}

/** When the mouse or keyboard was last used, without a mouse that only trembles. */
export function createUse({ clock = Date.now } = {}) {
  let any = -Infinity
  let own = -Infinity
  const moves = { true: { x: 0, y: 0, at: 0 }, false: { x: 0, y: 0, at: 0 } }
  return {
    heard(input) {
      const at = clock()
      if (input.key === undefined && !input.placed && !input.buttons) {
        const m = moves[input.real]
        if (at - m.at > STILL_MS) m.x = m.y = 0
        m.x += input.dx
        m.y += input.dy
        m.at = at
        if (Math.abs(m.x) + Math.abs(m.y) <= TREMBLE) return
      }
      any = at
      if (input.real) own = at
    },
    /** Milliseconds since anybody used them, also a program: somebody may control this computer from another one. */
    idle: () => clock() - any,
    /** Has the person at this computer used them since? */
    since: (at) => own > at,
  }
}

const listeners = new Set()
let ending
let use
/** As `createUse`; undefined while nobody listens, or where the system does not tell. */
export const idle = () => use?.idle()
export const usedSince = (at) => use?.since(at)
async function begin(electron) {
  const { default: koffi } = await import('koffi')
  const user32 = koffi.load('user32.dll')
  const Register = user32.func('bool __stdcall RegisterRawInputDevices(const uint8 *devices, uint32 count, uint32 size)')
  const Read = user32.func('uint32 __stdcall GetRawInputData(intptr input, uint32 command, _Out_ uint8 *data, _Inout_ uint32 *size, uint32 header)')
  const register = (flags, handle) => {
    const devices = Buffer.alloc(32)
    for (const [at, usage] of [[0, 2], [16, 6]]) {
      devices.writeUInt16LE(1, at)
      devices.writeUInt16LE(usage, at + 2)
      devices.writeUInt32LE(flags, at + 4)
      devices.writeBigInt64LE(handle, at + 8)
    }
    return Register(devices, 2, 16)
  }
  const window = new electron.BaseWindow({ show: false, width: 1, height: 1, frame: false, skipTaskbar: true })
  const twice = createTwice({ run: () => { for (const run of [...listeners]) run() } })
  const heard = createUse()
  window.hookWindowMessage(WM_INPUT, (_w, l) => {
    const raw = Buffer.alloc(64)
    const size = [raw.length]
    if (Read(l.readBigInt64LE(0), READ, raw, size, HEADER) > raw.length) return
    const input = readInput(raw)
    if (!input) return
    heard.heard(input)
    if (input.real && input.key !== undefined) twice(input)
  })
  const end = () => { use = undefined; register(REMOVE, 0n); if (!window.isDestroyed()) window.destroy() }
  if (!register(FROM_ANYWHERE, window.getNativeWindowHandle().readBigInt64LE(0))) {
    end()
    throw new Error('Windows does not tell what is pressed')
  }
  use = heard
  return end
}

/**
 * Calls `run` when the person presses Escape twice, in any program. On Windows only.
 * @returns {() => void} ends it
 */
export function onEscapeTwice({ electron, run, start = begin }) {
  const mine = () => run()
  listeners.add(mine)
  ending ??= start(electron).catch((error) => { console.error('Escape twice does not work:', error?.message); return () => {} })
  return () => {
    if (!listeners.delete(mine) || listeners.size > 0) return
    const last = ending
    ending = undefined
    void last?.then((end) => end())
  }
}
