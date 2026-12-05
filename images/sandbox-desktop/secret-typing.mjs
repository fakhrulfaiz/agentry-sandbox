// type_secret for desktop-mcp: types a Vault secret granted to this chat into the focused field. The value is read from
// the session's secrets folder (DSH_SECRETS_DIR, one file per granted secret) and goes to xdotool on its standard input,
// never on a command line, and never into a result, an error or a log. Only the name and the length are reported.
import { readdir, readFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { recordStep } from './recording.mjs'

export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/

/** The names of the secrets granted to this chat (the files of its secrets folder), sorted. */
export async function grantedNames(dir) {
  if (typeof dir !== 'string' || dir === '') return []
  try { return (await readdir(dir)).filter((n) => SECRET_NAME.test(n)).sort() } catch { return [] }
}

/** Runs `xdotool type --file -` with the value on stdin. */
export function xdotoolTypeStdin(value, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('xdotool', ['type', '--delay', '5', '--file', '-'], { env, stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (d) => { stderr += d.toString().slice(0, 200) })
    child.on('error', () => reject(new Error('could not run xdotool')))
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`xdotool failed (${String(code)})`))))
    child.stdin.on('error', () => undefined)
    child.stdin.end(value)
  })
}

/** Whether the page's host is the login's site or a subdomain of it. */
export function hostMatches(pageUrl, site) {
  try {
    const host = new URL(pageUrl).hostname.toLowerCase()
    const want = String(site).trim().toLowerCase()
    return want !== '' && (host === want || host.endsWith(`.${want}`))
  } catch { return false }
}

/**
 * The address of the page in the desktop browser: the first `page` target `GET /json` lists on the browser's debugging
 * port (the most recently used tab comes first in practice; there is no reliable "focused window" there).
 * @param fetchJson (url) => Promise<unknown>; default uses fetch with a short timeout
 * @returns the URL, or undefined when it cannot be read (Firefox, no debugging port, no page)
 */
export async function activePageUrl(fetchJson = async (url) => (await fetch(url, { signal: AbortSignal.timeout(1500) })).json()) {
  try {
    const targets = await fetchJson('http://127.0.0.1:9222/json')
    const page = Array.isArray(targets) ? targets.find((t) => t && t.type === 'page' && typeof t.url === 'string' && /^https?:/.test(t.url)) : undefined
    return page?.url
  } catch { return undefined }
}

/**
 * @param args the tool arguments ({ name, field? }); field is 'password' (default) or 'username' (logins only)
 * @param deps { dir: secrets folder, type(value): types it, pageUrl?(): the active page's address or undefined }
 * @returns { ok: true, text } or { ok: false, text } where text never contains a value
 */
export async function typeSecret(args, deps) {
  const names = await grantedNames(deps.dir)
  if (names.length === 0) return { ok: false, text: 'This chat has no secrets from the Vault, so there is nothing to type. Use request_sign_in to ask the person to sign in.' }
  const name = args?.name
  if (typeof name !== 'string' || !names.includes(name)) {
    return { ok: false, text: `No secret named ${typeof name === 'string' ? name.slice(0, 64).replace(/[^A-Za-z0-9_]/g, '?') : '(none)'} is granted to you. Granted: ${names.join(', ')}.` }
  }
  const field = args?.field === undefined ? 'password' : args.field
  if (field !== 'password' && field !== 'username') return { ok: false, text: 'field must be "password" or "username".' }
  const read = async (file) => { try { return await readFile(`${deps.dir}/${file}`, 'utf8') } catch { return undefined } }
  const username = await read(`${name}.username`)
  const site = (await read(`${name}.site`))?.trim()
  const login = username !== undefined
  if (field === 'username' && !login) return { ok: false, text: `${name} is not a login, so it has no username. Type it with field password (the default).` }
  let note = ''
  if (login && site) {
    const url = await (deps.pageUrl ?? activePageUrl)()
    if (url === undefined) note = ' The page address could not be read, so the site was not checked.'
    else if (!hostMatches(url, site)) {
      let host = 'unknown'
      try { host = new URL(url).hostname } catch { /* keep unknown */ }
      return { ok: false, text: `${name} is for ${site}; the page is ${host.slice(0, 100)}. Open ${site} first.` }
    }
  }
  const value = field === 'username' ? username : await read(name)
  if (value === undefined || value === '') return { ok: false, text: `Could not read ${name}${field === 'username' ? ' username' : ''}.` }
  const label = login ? `${name} ${field}` : name
  try { await deps.type(value) } catch (e) { return { ok: false, text: `Typing ${label} failed: ${e instanceof Error ? e.message : 'error'}` } }
  recordStep({ kind: 'secret', text: 'Typed a saved secret' })
  return { ok: true, text: `Typed ${label} (${String(value.length)} characters).${note}` }
}
