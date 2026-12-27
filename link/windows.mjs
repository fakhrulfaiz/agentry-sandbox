// What Windows says about a window, asked directly (user32, kernel32).
import koffi from 'koffi'
import { win32 } from 'node:path'

const user32 = koffi.load('user32.dll')
const kernel32 = koffi.load('kernel32.dll')
const GetWindowThreadProcessId = user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr hWnd, _Out_ uint32 *pid)')
const IsWindow = user32.func('bool __stdcall IsWindow(intptr hWnd)')
const IsIconic = user32.func('bool __stdcall IsIconic(intptr hWnd)')
const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr hWnd)')
const IsWindowEnabled = user32.func('bool __stdcall IsWindowEnabled(intptr hWnd)')
const GetWindow = user32.func('intptr __stdcall GetWindow(intptr hWnd, uint32 which)')
const FindWindowExW = user32.func('intptr __stdcall FindWindowExW(intptr parent, intptr after, str16 className, str16 title)')
const GetWindowRect = user32.func('bool __stdcall GetWindowRect(intptr hWnd, _Out_ int32 *rect)')
const GetWindowTextW = user32.func('int __stdcall GetWindowTextW(intptr hWnd, _Out_ uint8 *text, int max)')
const GetClipboardSequenceNumber = user32.func('uint32 __stdcall GetClipboardSequenceNumber()')
const OpenProcess = kernel32.func('intptr __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)')
const CloseHandle = kernel32.func('bool __stdcall CloseHandle(intptr handle)')
const QueryFullProcessImageNameW = kernel32.func('bool __stdcall QueryFullProcessImageNameW(intptr process, uint32 flags, _Out_ uint8 *path, _Inout_ uint32 *size)')
const QUERY_LIMITED = 0x1000
const OWNER = 4
const MOST_WINDOWS = 5_000

/** The whole path of a program. */
function pathOf(pid) {
  const process = OpenProcess(QUERY_LIMITED, false, pid)
  if (!process) return null
  try {
    const path = Buffer.alloc(65_536)
    const size = [32_767]
    return QueryFullProcessImageNameW(process, 0, path, size) ? path.toString('utf16le', 0, size[0] * 2) : null
  } finally {
    CloseHandle(process)
  }
}

const program = (pid) => {
  const path = pathOf(pid)
  return path && win32.basename(path)
}

/** Another number after each change of the clipboard. It says nothing about what is in it. */
export const clipboard = () => GetClipboardSequenceNumber()

/** @param {number} handle @returns {import('./shares.mjs').Look} */
export function look(handle) {
  if (!IsWindow(handle)) return { open: false, pid: 0, exe: null, title: '', minimized: false, width: 0, height: 0 }
  const pid = [0]
  GetWindowThreadProcessId(handle, pid)
  const text = Buffer.alloc(1024)
  const length = GetWindowTextW(handle, text, 512)
  return { open: true, pid: pid[0], exe: program(pid[0]), title: text.toString('utf16le', 0, length * 2), minimized: IsIconic(handle), ...size(handle) }
}

function size(handle) {
  const rect = [0, 0, 0, 0]
  GetWindowRect(handle, rect)
  return { width: rect[2] - rect[0], height: rect[3] - rect[1] }
}

/**
 * The visible windows that belong to one of `handles`, such as a "Save as" dialog: Windows knows which window opened
 * them. Ones without a title are menus and hints, unless they lock the window they belong to.
 * @param {number[]} handles @returns {{ handle: number, of: number }[]}
 */
export function dialogsOf(handles) {
  const roots = new Set(handles)
  const found = []
  let handle = 0
  for (let i = 0; i < MOST_WINDOWS && (handle = Number(FindWindowExW(0, handle, null, null))); i++) {
    if (roots.has(handle) || !IsWindowVisible(handle)) continue
    const owner = Number(GetWindow(handle, OWNER))
    let of = owner
    for (let up = 0; of && !roots.has(of) && up < 10; up++) of = Number(GetWindow(of, OWNER))
    if (!of || !roots.has(of)) continue
    const { width, height } = size(handle)
    if (width > 1 && height > 1 && (GetWindowTextW(handle, Buffer.alloc(8), 4) > 0 || !IsWindowEnabled(owner))) found.push({ handle, of })
  }
  return found
}

/** The own windows of a program, also minimized ones: `exe` in `dir` or in a folder of it. Their dialogs come by `dialogsOf`. */
export function windowsOf(dir, exe) {
  const found = []
  const known = new Map()
  const root = `${dir.replace(/\\+$/, '')}\\`.toLowerCase()
  const isIt = (pid) => {
    if (!known.has(pid)) {
      const path = pathOf(pid)?.toLowerCase()
      known.set(pid, !!path && path.startsWith(root) && win32.basename(path) === exe.toLowerCase())
    }
    return known.get(pid)
  }
  let handle = 0
  for (let i = 0; i < MOST_WINDOWS && (handle = Number(FindWindowExW(0, handle, null, null))); i++) {
    if (!IsWindowVisible(handle) || Number(GetWindow(handle, OWNER)) || GetWindowTextW(handle, Buffer.alloc(8), 4) === 0) continue
    const pid = [0]
    GetWindowThreadProcessId(handle, pid)
    if (!isIt(pid[0])) continue
    const { width, height } = size(handle)
    if (IsIconic(handle) || (width > 1 && height > 1)) found.push(handle)
  }
  return found
}
