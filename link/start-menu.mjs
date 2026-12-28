// The programs of the Start menu, by its shortcuts, and those of the Store (Notepad and Paint are): their name, and the
// program each opens.
import { execFile, spawn } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { join, win32 } from 'node:path'
import { promisify } from 'node:util'

const KEEP_MS = 60_000
/** Windows' own small programs that are fine; the rest of its folder is for running the system. */
const OWN = /^(notepad|mspaint|calc|wordpad|write|charmap|snippingtool|magnify|wmplayer)\.exe$/i
/** What opens another thing than its own program: a page in a browser, or a script. */
const OTHER = /^(chrome_proxy|msedge_proxy|pwahelper|brave_proxy)\.exe$/i
let last = { at: 0, apps: [] }
/** Asking for those of the Store starts PowerShell, so they are kept for longer. */
const KEEP_STORE_MS = 10 * 60_000
let store = { at: 0, apps: Promise.resolve([]) }
const SYSTEM = join(process.env.SystemRoot || 'C:\\Windows', 'System32')
// Only ordinary programs: the windows of the other kind all belong to one program of Windows, so they cannot be told apart.
const STORE = `$ErrorActionPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8
$packages=@{}; Get-AppxPackage | ForEach-Object { $packages[$_.PackageFamilyName]=$_.InstallLocation }
$found=Get-StartApps | Where-Object { $_.AppID -like '*!*' } | ForEach-Object {
  $family,$id=$_.AppID -split '!',2; $dir=$packages[$family]
  if ($dir) { [xml]$m=Get-Content -LiteralPath (Join-Path $dir 'AppxManifest.xml'); $a=$m.Package.Applications.Application | Where-Object { $_.Id -eq $id }
    if ($a.EntryPoint -eq 'Windows.FullTrustApplication' -and $a.Executable) { @{ name=$_.Name; id=$_.AppID; dir=$dir; program=$a.Executable } } } }
ConvertTo-Json -Compress -InputObject @($found)`

/** @param {{ target?: string, args?: string }} link @returns {import('./apps.mjs').App | undefined} */
export function appOf(name, from, { target = '', args = '' }, windows = process.env.SystemRoot || 'C:\\Windows') {
  let exe = win32.basename(target)
  const dir = win32.dirname(target)
  if (!/\.exe$/i.test(exe) || OTHER.test(exe) || /uninstall|\bremove\b/i.test(name)) return undefined
  if (dir.toLowerCase().startsWith(windows.toLowerCase()) && !OWN.test(exe)) return undefined
  // Programs that update themselves are started by their updater, which names them.
  const started = /^update\.exe$/i.test(exe) && /--processStart[ =]"?([^" ]+\.exe)/i.exec(args)?.[1]
  if (started) exe = win32.basename(started)
  return { name, exe, dir, from }
}

async function links(dir, deep = 0) {
  const found = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const parts = await Promise.all(found.map((f) => (f.isDirectory() ? (deep < 3 ? links(join(dir, f.name), deep + 1) : []) : /\.lnk$/i.test(f.name) ? [join(dir, f.name)] : [])))
  return parts.flat()
}

/** What PowerShell says. */
export const storeApps = (text) => JSON.parse(text).flatMap(({ name, id, dir, program }) => (name && dir && /^[\w.-]+![\w.-]+$/.test(id) && /\.exe$/i.test(program) ? [{ name, exe: win32.basename(program), dir, id }] : []))
function ofStore() {
  if (Date.now() - store.at > KEEP_STORE_MS) {
    store = { at: Date.now(), apps: promisify(execFile)(join(SYSTEM, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(STORE, 'utf16le').toString('base64')], { windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 })
      .then(({ stdout }) => storeApps(stdout), () => []) }
  }
  return store.apps
}

/** @returns {Promise<string>} why it did not open, or ''. */
export async function open(shell, { from, id }) {
  if (from) return shell.openPath(from)
  return new Promise((done) => {
    const p = spawn(join(SYSTEM, '..', 'explorer.exe'), [`shell:AppsFolder\\${id}`], { stdio: 'ignore', detached: true })
    p.on('error', (error) => done(error.message))
    p.on('spawn', () => { p.unref(); done('') })
  })
}

/** @param {Pick<typeof import('electron').shell, 'readShortcutLink'>} shell @param {(shortcut: string) => string} installerTarget the program of a shortcut that Windows Installer made */
export async function installed(shell, installerTarget = () => '', folders = [process.env.ProgramData, process.env.APPDATA].filter(Boolean).map((root) => join(root, 'Microsoft', 'Windows', 'Start Menu', 'Programs'))) {
  if (Date.now() - last.at < KEEP_MS) return last.apps
  const [found, more] = await Promise.all([Promise.all(folders.map((dir) => links(dir))), ofStore()])
  const apps = found.flat().flatMap((path) => {
    try {
      const link = shell.readShortcutLink(path)
      const target = /\.exe$/i.test(link.target) && !/\\Installer\\\{/i.test(link.target) ? link.target : installerTarget(path) || link.target
      return appOf(win32.basename(path, '.lnk'), path, { ...link, target }) ?? []
    } catch { return [] }
  })
  last = { at: Date.now(), apps: [...apps, ...more] }
  return last.apps
}
