// Escape twice, by the person's own hand, stops agents. Windows tells which keyboard a key came from (raw input), and
// for a key that a program made there is none: agents press Escape themselves. Nothing is held up or taken away, so
// the window in front still gets the key. Only Escape is looked at, and only while somebody listens.
const WITHIN_MS = 500
const ESCAPE = 0x1b
const WM_INPUT = 0x00ff
/** Also while another program is in front. */
const FROM_ANYWHERE = 0x0100
const REMOVE = 0x0001
const HEADER = 24
const READ = 0x10000003
const KEYBOARD = 1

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

/** What a RAWINPUT says of a key of a real keyboard; undefined for everything else. */
export function realKey(raw) {
  if (raw.length < HEADER + 8 || raw.readUInt32LE(0) !== KEYBOARD || raw.readBigUInt64LE(8) === 0n) return undefined
  return { key: raw.readUInt16LE(HEADER + 6), up: (raw.readUInt16LE(HEADER + 2) & 1) === 1 }
}

const listeners = new Set()
let ending
async function begin(electron) {
  const { default: koffi } = await import('koffi')
  const user32 = koffi.load('user32.dll')
  const Register = user32.func('bool __stdcall RegisterRawInputDevices(const uint8 *devices, uint32 count, uint32 size)')
  const Read = user32.func('uint32 __stdcall GetRawInputData(intptr input, uint32 command, _Out_ uint8 *data, _Inout_ uint32 *size, uint32 header)')
  const register = (flags, handle) => {
    const device = Buffer.alloc(16)
    device.writeUInt16LE(1, 0)
    device.writeUInt16LE(6, 2)
    device.writeUInt32LE(flags, 4)
    device.writeBigInt64LE(handle, 8)
    return Register(device, 1, 16)
  }
  const window = new electron.BaseWindow({ show: false, width: 1, height: 1, frame: false, skipTaskbar: true })
  const twice = createTwice({ run: () => { for (const run of [...listeners]) run() } })
  window.hookWindowMessage(WM_INPUT, (_w, l) => {
    const raw = Buffer.alloc(64)
    const size = [raw.length]
    if (Read(l.readBigInt64LE(0), READ, raw, size, HEADER) > raw.length) return
    const key = realKey(raw)
    if (key) twice(key)
  })
  const end = () => { register(REMOVE, 0n); if (!window.isDestroyed()) window.destroy() }
  if (!register(FROM_ANYWHERE, window.getNativeWindowHandle().readBigInt64LE(0))) {
    end()
    throw new Error('Windows does not tell keys')
  }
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
