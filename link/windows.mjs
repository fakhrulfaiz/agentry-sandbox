// What Windows says about a window, asked directly (user32, kernel32).
import koffi from 'koffi'
import { win32 } from 'node:path'

const user32 = koffi.load('user32.dll')
const kernel32 = koffi.load('kernel32.dll')
const msi = koffi.load('msi.dll')
const MsiGetShortcutTargetW = msi.func('uint32 __stdcall MsiGetShortcutTargetW(str16 path, _Out_ uint8 *product, _Out_ uint8 *feature, _Out_ uint8 *component)')
const MsiGetComponentPathW = msi.func('int32 __stdcall MsiGetComponentPathW(str16 product, str16 component, _Out_ uint8 *path, _Inout_ uint32 *size)')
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
const CreateToolhelp32Snapshot = kernel32.func('intptr __stdcall CreateToolhelp32Snapshot(uint32 flags, uint32 pid)')
const Process32FirstW = kernel32.func('bool __stdcall Process32FirstW(intptr snapshot, _Inout_ uint8 *entry)')
const Process32NextW = kernel32.func('bool __stdcall Process32NextW(intptr snapshot, _Inout_ uint8 *entry)')
const QUERY_LIMITED = 0x1000
const SNAP_PROCESS = 2
/** PROCESSENTRY32W on 64 bits: its size, and where the number, the parent's number and the name are. */
const ENTRY = { size: 568, pid: 8, parent: 32, name: 44 }
const OWNER = 4
const MOST_WINDOWS = 5_000

/** The program of a shortcut that Windows Installer made: the shortcut itself names only an icon. '' for any other. */
export function installerTarget(shortcut) {
  const [product, feature, component] = [Buffer.alloc(78), Buffer.alloc(78), Buffer.alloc(78)]
  if (MsiGetShortcutTargetW(shortcut, product, feature, component) !== 0) return ''
  const text = (b) => b.toString('utf16le').split('\0', 1)[0]
  const path = Buffer.alloc(4096)
  const size = [2047]
  // 3: it is on this computer.
  return MsiGetComponentPathW(text(product), text(component), path, size) === 3 ? path.toString('utf16le', 0, size[0] * 2) : ''
}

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
  if (!IsWindow(handle)) return { open: false, pid: 0, exe: null, title: '', minimized: false, hidden: false, width: 0, height: 0 }
  const pid = [0]
  GetWindowThreadProcessId(handle, pid)
  const text = Buffer.alloc(1024)
  const length = GetWindowTextW(handle, text, 512)
  return { open: true, pid: pid[0], exe: program(pid[0]), title: text.toString('utf16le', 0, length * 2), minimized: IsIconic(handle), hidden: !IsWindowVisible(handle), ...size(handle) }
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

/** The visible windows with a title that belong to no other window, also minimized ones. */
function* mainWindows() {
  let handle = 0
  for (let i = 0; i < MOST_WINDOWS && (handle = Number(FindWindowExW(0, handle, null, null))); i++) {
    const text = Buffer.alloc(1024)
    if (!IsWindowVisible(handle) || Number(GetWindow(handle, OWNER))) continue
    const length = GetWindowTextW(handle, text, 512)
    if (length === 0) continue
    const { width, height } = size(handle)
    if (!IsIconic(handle) && (width < 2 || height < 2)) continue
    const pid = [0]
    GetWindowThreadProcessId(handle, pid)
    yield { handle, pid: pid[0], title: text.toString('utf16le', 0, length * 2) }
  }
}

/** Whether a process is this program: `exe` in `dir` or in a folder of it. */
function isProgram({ dir, exe }) {
  const root = `${dir.replace(/\\+$/, '')}\\`.toLowerCase()
  const known = new Map()
  return (pid) => {
    if (!known.has(pid)) {
      const path = pathOf(pid)?.toLowerCase()
      known.set(pid, !!path && path.startsWith(root) && win32.basename(path) === exe.toLowerCase())
    }
    return known.get(pid)
  }
}

/** The own windows of a program. Their dialogs come by `dialogsOf`. */
export function windowsOf(dir, exe) {
  const isIt = isProgram({ dir, exe })
  return [...mainWindows()].filter((w) => isIt(w.pid)).map((w) => w.handle)
}

/** Every process, with the one that started it. */
function processes() {
  const all = []
  const snapshot = Number(CreateToolhelp32Snapshot(SNAP_PROCESS, 0))
  if (snapshot === -1) return all
  try {
    const entry = Buffer.alloc(ENTRY.size)
    entry.writeUInt32LE(ENTRY.size, 0)
    for (let more = Process32FirstW(snapshot, entry); more; more = Process32NextW(snapshot, entry)) {
      all.push({ pid: entry.readUInt32LE(ENTRY.pid), parent: entry.readUInt32LE(ENTRY.parent), exe: entry.toString('utf16le', ENTRY.name).split('\0', 1)[0] })
    }
  } finally {
    CloseHandle(snapshot)
  }
  return all
}

/**
 * The windows of other programs that this one started, itself or through a helper. `family`: its processes at the last
 * look; it is brought up to date here.
 * @param {{ dir: string, exe: string }} app @param {Set<number>} family @returns {{ exe: string, dir: string, title: string }[]}
 */
export function openedBy(app, family) {
  const all = processes()
  const isIt = isProgram(app)
  for (const p of all) if (p.exe.toLowerCase() === app.exe.toLowerCase() && isIt(p.pid)) family.add(p.pid)
  // Also what a helper started that ended since. Only then those that ended go: Windows gives their numbers away again.
  for (let more = true; more;) {
    more = false
    for (const p of all) if (!family.has(p.pid) && family.has(p.parent)) more = Boolean(family.add(p.pid))
  }
  const alive = new Set(all.map((p) => p.pid))
  for (const pid of family) if (!alive.has(pid)) family.delete(pid)
  return [...mainWindows()].flatMap(({ pid, title }) => {
    const path = family.has(pid) && !isIt(pid) ? pathOf(pid) : null
    return path ? [{ exe: win32.basename(path), dir: win32.dirname(path), title }] : []
  })
}
