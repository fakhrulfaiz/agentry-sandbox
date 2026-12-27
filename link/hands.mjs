// The real mouse and keyboard of this computer, for control by hand from the page (user32, dwmapi). Which window may
// get them is decided in control.mjs; here is what Windows says about where they would land.
import koffi from 'koffi'

const user32 = koffi.load('user32.dll')
const kernel32 = koffi.load('kernel32.dll')
const dwmapi = koffi.load('dwmapi.dll')
const SendInput = user32.func('uint32 __stdcall SendInput(uint32 count, const uint8 *inputs, int size)')
const GetForegroundWindow = user32.func('intptr __stdcall GetForegroundWindow()')
const SetForegroundWindow = user32.func('bool __stdcall SetForegroundWindow(intptr hWnd)')
const POINT = koffi.struct('POINT', { x: 'int32', y: 'int32' })
const WindowFromPoint = user32.func('__stdcall', 'WindowFromPoint', 'intptr', [POINT])
const GetAncestor = user32.func('intptr __stdcall GetAncestor(intptr hWnd, uint32 which)')
const GetWindow = user32.func('intptr __stdcall GetWindow(intptr hWnd, uint32 which)')
const GetClassNameW = user32.func('int __stdcall GetClassNameW(intptr hWnd, _Out_ uint8 *name, int max)')
const GetWindowThreadProcessId = user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr hWnd, _Out_ uint32 *pid)')
const GetCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ int32 *point)')
const GetLastInputInfo = user32.func('bool __stdcall GetLastInputInfo(_Inout_ uint32 *info)')
const GetSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int index)')
const MapVirtualKeyW = user32.func('uint32 __stdcall MapVirtualKeyW(uint32 code, uint32 type)')
const VkKeyScanExW = user32.func('int16 __stdcall VkKeyScanExW(uint16 letter, intptr layout)')
const MapVirtualKeyExW = user32.func('uint32 __stdcall MapVirtualKeyExW(uint32 code, uint32 type, intptr layout)')
const GetKeyboardLayout = user32.func('intptr __stdcall GetKeyboardLayout(uint32 thread)')
const GetKeyState = user32.func('int16 __stdcall GetKeyState(int key)')
const GetTickCount = kernel32.func('uint32 __stdcall GetTickCount()')
const DwmGetWindowAttribute = dwmapi.func('int __stdcall DwmGetWindowAttribute(intptr hWnd, uint32 attribute, _Out_ int32 *rect, uint32 size)')

const ROOT = 2
const OWNER = 4
const VISIBLE_FRAME = 9
const MOVE = 0x0001 | 0x4000 | 0x8000
const DOWN = [0x0002, 0x0020, 0x0008]
const UP = [0x0004, 0x0040, 0x0010]
const WHEEL = 0x0800
const SIDEWAYS = 0x1000
const KEY_UP = 0x0002
const FAR = 0x0001
const LETTER = 0x0004
const MODIFIERS = { ctrl: 0x11, shift: 0x10, alt: 0x12 }
const KEYS = { return: 0x0d, escape: 0x1b, tab: 0x09, space: 0x20, backspace: 0x08, delete: 0x2e, up: 0x26, down: 0x28, left: 0x25, right: 0x27, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22 }
/** Keys that also exist on the number block; without this Windows takes them for those. */
const FAR_KEYS = new Set([0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2e])
/** Menus and lists that belong to no window, but are opened by one. */
const LOOSE = new Set(['#32768', 'ComboLBox'])
/** Windows counts in steps of up to 16 ms, and notes our own input a moment later. */
const OURS_MS = 60
const NEAR = 3
/** A program needs a moment to open a cell for its first letter, and to leave it. */
const CELL_MS = 20

const mouse = (flags, { dx = 0, dy = 0, data = 0 } = {}) => {
  const b = Buffer.alloc(40)
  b.writeInt32LE(dx, 8)
  b.writeInt32LE(dy, 12)
  b.writeInt32LE(data, 16)
  b.writeUInt32LE(flags, 20)
  return b
}
const press = (code, flags = 0) => {
  const b = Buffer.alloc(40)
  b.writeUInt32LE(1, 0)
  b.writeUInt16LE(flags & LETTER ? 0 : code, 8)
  b.writeUInt16LE(flags & LETTER ? code : MapVirtualKeyW(code, 0), 10)
  b.writeUInt32LE(flags | (!(flags & LETTER) && FAR_KEYS.has(code) ? FAR : 0), 12)
  return b
}
const letter = (code) => [press(code, LETTER), press(code, LETTER | KEY_UP)]
/** Chinese, Japanese and Korean: what is typed there goes into a list of suggestions first. */
const SUGGESTS = new Set([0x04, 0x11, 0x12])
/**
 * Keys that write `text` in the window in front. Real keys where its keyboard has them: a letter without a key is
 * dropped by some programs, or taken for another key (those built with winit).
 */
function typed(text) {
  const layout = Number(GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), [0])))
  const isCaps = (GetKeyState(0x14) & 1) === 1
  return Array.from({ length: text.length }, (_, i) => text.charCodeAt(i)).flatMap((c) => {
    if (c === 9 || c === 10) return [press(c === 9 ? KEYS.tab : KEYS.return), press(c === 9 ? KEYS.tab : KEYS.return, KEY_UP)]
    const found = VkKeyScanExW(c, layout)
    const [key, needs] = [found & 0xff, (found >> 8) & 0xff]
    // -1: the keyboard does not have it. 1 is shift; ctrl and alt would be a shortcut. A dead key writes nothing yet.
    if (found === -1 || needs > 1 || c > 0x7e || SUGGESTS.has(layout & 0x3ff) || MapVirtualKeyExW(key, 2, layout) & 0x8000_0000) return letter(c)
    const isShift = (needs === 1) !== (isCaps && /[a-z]/i.test(String.fromCharCode(c)))
    const down = [press(key), press(key, KEY_UP)]
    return isShift ? [press(MODIFIERS.shift), ...down, press(MODIFIERS.shift, KEY_UP)] : down
  })
}
const pidOf = (handle) => {
  const pid = [0]
  GetWindowThreadProcessId(handle, pid)
  return pid[0]
}
const classOf = (handle) => {
  const name = Buffer.alloc(128)
  return name.toString('utf16le', 0, GetClassNameW(handle, name, 64) * 2)
}
/** Is this window the shared one, or something that it opened, such as its menu or a list? */
function belongs(handle, w) {
  const root = Number(GetAncestor(handle, ROOT)) || handle
  // On a whole screen all windows count, but never those of this app: there the person at the computer decides.
  if (w.screen) return pidOf(root) !== process.pid
  let up = root
  for (let i = 0; up && i < 10; i++) {
    if (up === w.handle) return true
    up = Number(GetWindow(up, OWNER))
  }
  return pidOf(root) === w.pid && LOOSE.has(classOf(root))
}
const lastInput = () => {
  const info = [8, 0]
  GetLastInputInfo(info)
  return info[1]
}
/** Milliseconds since the last key, click or movement on this computer, from anybody. */
export const idleFor = () => (GetTickCount() - lastInput()) >>> 0
const pointer = () => {
  const at = [0, 0]
  GetCursorPos(at)
  return { x: at[0], y: at[1] }
}

/** `usedSince(ms)`: has the person used the mouse or keyboard since? Undefined when that is not known. */
export function createHands({ usedSince = () => undefined } = {}) {
  let held = []
  let buttons = []
  /** Where we put the pointer, and when we last sent something: what differs came from the person. */
  let put
  let sentAt = 0
  let lookedAt = 0
  function send(...inputs) {
    if (inputs.length === 0) return
    SendInput(inputs.length, Buffer.concat(inputs), 40)
    sentAt = GetTickCount()
  }
  const hold = (modifiers) => {
    held.push(...modifiers)
    return modifiers.map((m) => press(MODIFIERS[m]))
  }
  const free = () => held.splice(0).reverse().map((m) => press(MODIFIERS[m], KEY_UP))
  return {
    start() {
      put = undefined
      sentAt = GetTickCount()
      lookedAt = Date.now()
    },
    /** Did somebody at this computer use the mouse or the keyboard? */
    person() {
      const at = pointer()
      const used = usedSince(lookedAt) ?? ((lastInput() - sentAt) | 0) > OURS_MS
      lookedAt = Date.now()
      const moved = put !== undefined && (Math.abs(at.x - put.x) > NEAR || Math.abs(at.y - put.y) > NEAR)
      if (!moved && !used) return false
      put = undefined
      sentAt = GetTickCount()
      return true
    },
    /** What of the window is seen: without the borders that nobody sees. */
    frame(handle) {
      const r = [0, 0, 0, 0]
      DwmGetWindowAttribute(handle, VISIBLE_FRAME, r, 16)
      return { x: r[0], y: r[1], width: r[2] - r[0], height: r[3] - r[1] }
    },
    under: (at, w) => belongs(Number(WindowFromPoint(at)), w),
    /** Brings the window to the front. False when Windows does not let us. */
    front(w) {
      if (belongs(Number(GetForegroundWindow()), w)) return true
      if (w.screen) return false
      SetForegroundWindow(w.handle)
      if (belongs(Number(GetForegroundWindow()), w)) return true
      // Windows allows it to the program that sent the last input, also when that did nothing.
      send(mouse(0))
      SetForegroundWindow(w.handle)
      return belongs(Number(GetForegroundWindow()), w)
    },
    move(at) {
      const [left, top, width, height] = [76, 77, 78, 79].map((i) => GetSystemMetrics(i))
      send(mouse(MOVE, { dx: Math.ceil(((at.x - left) * 65_536) / width), dy: Math.ceil(((at.y - top) * 65_536) / height) }))
      put = at
    },
    down(button, modifiers) {
      send(...hold(modifiers), mouse(DOWN[button]))
      buttons.push(button)
    },
    wheel(dx, dy, modifiers) {
      send(...hold(modifiers), ...(dy ? [mouse(WHEEL, { data: -dy * 120 })] : []), ...(dx ? [mouse(SIDEWAYS, { data: dx * 120 })] : []), ...free())
    },
    text: (text) => send(...typed(text)),
    /** Writes with real keys in the window in front, as a person would. `check` runs before each piece, and ends it by throwing. */
    async write(w, text, check, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
      const before = Number(GetForegroundWindow())
      try {
        // The first letter opens a cell; what comes at once after it is lost.
        for (const piece of text.match(/[\t\n]|(?<![^\t\n])[^\t\n]|[^\t\n]+[\t\n]?/g) ?? []) {
          check()
          if (!this.front(w)) return false
          send(...typed(piece))
          await wait(CELL_MS)
        }
        return true
      } finally {
        if (before && !belongs(before, w)) SetForegroundWindow(before)
      }
    },
    key(name, modifiers) {
      const code = KEYS[name] ?? (/^f\d+$/.test(name) ? 0x6f + Number(name.slice(1)) : name.toUpperCase().charCodeAt(0))
      send(...hold(modifiers), press(code), press(code, KEY_UP), ...free())
    },
    /** Every button and key that is still down. */
    letGo: () => send(...buttons.splice(0).map((b) => mouse(UP[b])), ...free()),
  }
}
