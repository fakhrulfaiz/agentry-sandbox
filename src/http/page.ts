/** The page of the service (`/`), built from `web/` into `src/page/`. Files are read once; nothing else can be asked for. */
import { readdirSync, readFileSync } from 'node:fs'
import type http from 'node:http'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = fileURLToPath(new URL('../page/', import.meta.url))
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.md': 'text/plain; charset=utf-8' }
/** `unsafe-inline` is for styles only: the terminal and the screen set theirs from a script. */
const POLICY = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

export function createPage() {
  const files = new Map<string, Buffer>()
  try {
    for (const name of readdirSync(DIR)) files.set(name, readFileSync(`${DIR}${name}`))
  } catch {
    // Not built: the API works without it.
  }
  /** Answers when the path is one of the page's; false otherwise. */
  return (path: string, res: http.ServerResponse): boolean => {
    const name = path === '/' ? 'index.html' : path.startsWith('/page/') ? path.slice('/page/'.length) : undefined
    const body = name === undefined ? undefined : files.get(name)
    if (!body) return false
    res.writeHead(200, { 'content-type': TYPES[extname(name!)] ?? 'application/octet-stream', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': POLICY })
    res.end(body)
    return true
  }
}
