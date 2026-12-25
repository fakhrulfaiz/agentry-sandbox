/**
 * Signing in to the page with a key. A browser cannot send an `Authorization` header with a WebSocket or an image, so
 * the page trades the key once for a cookie: signed, HttpOnly, and good for 7 days or until its key is revoked.
 *
 * What comes out of a sandbox is served from this same address, so the cookie is worth less than a key (`mayUse`):
 * it reaches only the desktop's two ports, needs the page's own Origin to change anything, and what a sandbox answers
 * is marked `sandbox` so that a browser never runs it as part of the page.
 *
 * An admin key opens the same page with the parts that manage the service.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type http from 'node:http'

const NAME = 'agentry_sandbox'
const DAYS = 7
/** The desktop image's VNC socket and its screen server. */
const SCREEN_PORTS = new Set(['6080', '6081'])

/** `user` reaches what is their own; `admin` also `/v1/admin/*`. The page shows each role its views (`web/src/views.tsx`). */
export type Role = 'user' | 'admin'

/** `key` names the key it was made with, never the key itself, so that revoking it ends the session. */
export interface Session { owner: string | null; key: string; until: number }
/** `id` tells two sessions of the same key apart. */
export interface OpenSession extends Session { id: string }

export const INERT = { 'content-security-policy': "default-src 'none'; sandbox", 'x-content-type-options': 'nosniff' }

export function createSessions(secret: string, now: () => number = Date.now) {
  const sign = (body: string) => createHmac('sha256', secret).update(`page-session:${body}`).digest('base64url')
  const cookie = (value: string, seconds: number, secure: boolean) => `${NAME}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${String(seconds)}${secure ? '; Secure' : ''}`
  return {
    /** `secure`: the browser then never sends it over plain http. */
    open(owner: string | null, key: string, secure: boolean): string {
      const body = Buffer.from(JSON.stringify({ owner, key, until: now() + DAYS * 86_400_000 } satisfies Session)).toString('base64url')
      return cookie(`${body}.${sign(body)}`, DAYS * 86_400, secure)
    },
    end: (secure: boolean) => cookie('', 0, secure),
    read(req: http.IncomingMessage): OpenSession | undefined {
      const value = (req.headers.cookie ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${NAME}=`))?.slice(NAME.length + 1)
      const [body, mac] = value?.split('.') ?? []
      if (!body || !mac) return undefined
      const a = Buffer.from(mac)
      const b = Buffer.from(sign(body))
      if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined
      const s = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Session
      return s.until > now() ? { ...s, id: mac } : undefined
    },
  }
}

/** Whether the request comes from a page of this very address. Browsers send Origin with every write and every WebSocket. */
export function sameOrigin(req: http.IncomingMessage): boolean {
  try {
    return new URL(req.headers.origin ?? '').host === req.headers.host
  } catch {
    return false
  }
}

/** Whether the page is open at an https address. Its Origin says so, also behind a proxy that says nothing. */
export const overHttps = (req: http.IncomingMessage): boolean => req.headers.origin?.startsWith('https://') === true

/** Why a request with only the cookie is refused, or undefined when it may go on. */
export function mayUse(req: http.IncomingMessage, path: string, upgrade = false): string | undefined {
  const reads = !upgrade && (req.method === 'GET' || req.method === 'HEAD')
  if (!reads && !sameOrigin(req)) return 'this must come from the page itself'
  const port = /^\/v1\/sandboxes\/[^/]+\/ports\/(\d+)(?:\/|$)/.exec(path)?.[1]
  if (port !== undefined && !SCREEN_PORTS.has(port)) return 'the page reaches only the ports of the screen; use a key'
  return undefined
}
