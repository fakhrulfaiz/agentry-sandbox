// Self-update, only for a signed and installed copy. An installer runs only if Windows finds its signature good, the
// signer is the one of this app, and the file itself says it is Agentry Link of the announced, newer version.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** One release that only holds the newest Link installer: the other releases of the repository are the service's. */
export const FEED = 'https://github.com/fakhrulfaiz/agentry-sandbox/releases/download/link-update/'
const PRODUCT = 'Agentry Link'
const EVERY_MS = 4 * 60 * 60 * 1000

/** The names an update must be signed with; none means no updates: unsigned, not installed, or not Windows. */
export function signers({ platform, packaged, exe, resources, load, exists = existsSync, read = readFileSync }) {
  if (platform !== 'win32' || !packaged || !exists(join(dirname(exe), `Uninstall ${PRODUCT}.exe`))) return []
  try {
    return [load(read(join(resources, 'app-update.yml'), 'utf8'))?.publisherName ?? []].flat().filter((n) => typeof n === 'string' && n)
  } catch {
    return []
  }
}

export function newer(version, than) {
  const parts = (v) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number)
  const a = parts(version), b = parts(than)
  if (!a || !b) return false
  const i = a.findIndex((n, at) => n !== b[at])
  return i >= 0 && a[i] > b[i]
}

/** `CN=Name, O="A, B"` as pairs. */
const pairs = (dn) => new Map([...String(dn).matchAll(/(\w+)=("(?:[^"]|"")*"|[^,]*)/g)].map(([, k, v]) => [k.toUpperCase(), v.startsWith('"') ? v.slice(1, -1).replaceAll('""', '"') : v.trim()]))

/** A publisher name is a whole subject, all of which must match, or only the name in it. */
function signedBy(subject, publisher) {
  const has = pairs(subject), wanted = pairs(publisher)
  return wanted.size ? [...wanted].every(([k, v]) => has.get(k) === v) : has.get('CN') === publisher
}

/** Why this file must not be run, or nothing. */
export function refusal(found, { publishers, version, current }) {
  if (found?.status !== 'Valid') return 'its signature is not good'
  if (!publishers.some((p) => signedBy(found.subject, p))) return 'somebody else signed it'
  if (found.product?.trim() !== PRODUCT) return 'it is another program'
  if (found.version?.trim() !== version || !newer(version, current)) return 'it is not the newer version that was announced'
}

const ASK = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$s = Get-AuthenticodeSignature -LiteralPath $env:LINK_FILE
$v = (Get-Item -LiteralPath $env:LINK_FILE).VersionInfo
@{ status = [string]$s.Status; subject = $s.SignerCertificate.Subject; product = $v.ProductName; version = $v.ProductVersion } | ConvertTo-Json -Compress`

/** What Windows says about a file. Anything that goes wrong rejects, so the file is not run. */
export function inspect(file, execFile, env = process.env) {
  // A PSModulePath of PowerShell 7 breaks the Windows one.
  const { PSModulePath, ...rest } = env
  const powershell = join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve, reject) => {
    execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', ASK], { env: { ...rest, LINK_FILE: file }, timeout: 60_000, windowsHide: true }, (error, out) => {
      if (error) return reject(error)
      try { resolve(JSON.parse(out)) } catch (e) { reject(e) }
    })
  })
}

/** @param {{ updater: any, publishers: string[], current: string, look(file: string): Promise<object>, busy(): boolean, onChange(): void }} o */
export function createUpdate({ updater, publishers, current, look, busy, onChange }) {
  Object.assign(updater, { autoDownload: false, autoInstallOnAppQuit: false, allowDowngrade: false, allowPrerelease: false, disableWebInstaller: true })
  updater.setFeedURL({ provider: 'generic', url: FEED })
  let ready
  let working = false
  async function bad(file, version) {
    const why = refusal(await look(file), { publishers, version, current })
    if (why) console.error(`update ${version} refused: ${why}`)
    return why
  }
  async function alone(run) {
    if (working) return
    working = true
    try {
      return await run()
    } catch (error) {
      console.error('update failed:', error?.message)
    } finally {
      working = false
    }
  }
  return {
    ready: () => ready?.version,
    check: () => alone(async () => {
      const info = (await updater.checkForUpdates())?.updateInfo
      if (!info || !newer(info.version, current) || info.version === ready?.version) return
      // Only files of the feed itself: a list could name another address.
      const names = [...(info.files ?? []).map((f) => f.url), ...(info.path ? [info.path] : [])]
      if (info.packages || !names.length || !names.every((n) => /^[\w-][\w.-]*\.exe$/.test(n))) throw new Error('the list of the update names other files')
      ready = undefined
      onChange()
      const [file] = await updater.downloadUpdate()
      if (await bad(file, info.version)) return
      ready = { file, version: info.version }
      onChange()
    }),
    /** Only when the person asks, and never while a window is shared or used. */
    install: () => alone(async () => {
      if (!ready || busy()) return
      if (await bad(ready.file, ready.version)) {
        ready = undefined
        return onChange()
      }
      // Something may have been shared while Windows looked at the file.
      if (!busy()) updater.quitAndInstall(true, true)
    }),
  }
}

/** The update of this copy of the app, or nothing when it must not update itself. */
export async function startUpdate({ app, busy, onChange }) {
  if (!app.isPackaged || process.platform !== 'win32') return
  const { load } = (await import('js-yaml')).default
  const publishers = signers({ platform: process.platform, packaged: app.isPackaged, exe: process.execPath, resources: process.resourcesPath, load })
  if (!publishers.length) return
  const { autoUpdater } = (await import('electron-updater')).default
  const { execFile } = await import('node:child_process')
  const update = createUpdate({ updater: autoUpdater, publishers, current: app.getVersion(), look: (file) => inspect(file, execFile), busy, onChange })
  void update.check()
  setInterval(update.check, EVERY_MS)
  return update
}
