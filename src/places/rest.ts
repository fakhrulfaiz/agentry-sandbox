/** Requests to a provider's API over TCP, TLS (also with a pinned or private certificate) or a local socket. Redirects are not followed, so a key goes to no other address. */
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import WebSocket from 'ws'
import { HostKeyChangedError, TransientPlaceError } from './driver.ts'
import { fingerprint } from './ssh.ts'

export interface Target {
  /** What people call it, for messages. */
  name: string
  url: string
  /** A Unix socket or named pipe to use in place of the host in `url`. */
  socketPath?: string
  ca?: string
  cert?: string
  key?: string
  /** For a self-signed certificate: only this one (`SHA256:...`) is accepted. Null: any, only to show it (`seen`), and nothing is sent. */
  pinned?: string | null
  seen?: (fingerprint: string) => void
  /** Removed from every message. */
  secrets?: string[]
}

export interface Answer {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

export const jsonOf = (a: Answer): Record<string, unknown> => {
  try {
    return (JSON.parse(a.body.toString('utf8')) ?? {}) as Record<string, unknown>
  } catch {
    return {}
  }
}

export const scrub = (t: Target, text: string) => (t.secrets ?? []).filter(Boolean).reduce((s, secret) => s.split(secret).join('***'), text)

/** The certificate is checked before the first byte of a request is sent. */
function pinnedSocket(t: Target): Promise<tls.TLSSocket> {
  const u = new URL(t.url)
  const host = u.hostname.replace(/^\[|\]$/gu, '')
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host, port: Number(u.port || 443), ...(/^[\d.]+$|:/u.test(host) ? {} : { servername: host }), rejectUnauthorized: false })
    s.setTimeout(10_000, () => s.destroy(new Error('no answer')))
    s.once('error', reject)
    s.once('secureConnect', () => {
      s.setTimeout(0)
      const seen = fingerprint(s.getPeerCertificate().raw)
      t.seen?.(seen)
      if (t.pinned === seen) return resolve(s)
      s.destroy()
      reject(t.pinned === null ? new Error('its certificate is not confirmed yet') : new HostKeyChangedError('the certificate changed'))
    })
  })
}

export async function send(t: Target, method: string, path: string, opts: { headers?: Record<string, string>; json?: unknown; body?: string | Buffer; timeoutMs?: number } = {}): Promise<Answer> {
  const timeoutMs = opts.timeoutMs ?? 30_000
  const body = opts.json !== undefined ? JSON.stringify(opts.json) : opts.body
  const url = new URL(t.url.replace(/\/+$/u, '') + path)
  try {
    const socket = t.pinned !== undefined ? await pinnedSocket(t) : undefined
    // No `agent` with a checked socket: Node would open another connection.
    return await new Promise<Answer>((resolve, reject) => {
      const req = (url.protocol === 'https:' ? https : http).request(url, {
        method,
        headers: { ...(opts.json !== undefined ? { 'content-type': 'application/json' } : {}), ...(body !== undefined ? { 'content-length': Buffer.byteLength(body) } : {}), ...opts.headers },
        ...(t.socketPath ? { socketPath: t.socketPath } : {}),
        ...(t.ca ? { ca: t.ca } : {}),
        ...(t.cert ? { cert: t.cert } : {}),
        ...(t.key ? { key: t.key } : {}),
        ...(socket ? { createConnection: () => socket } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      }, (res) => {
        const parts: Buffer[] = []
        res.on('data', (c: Buffer) => parts.push(c))
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }))
      })
      req.on('error', reject)
      req.end(body)
    })
  } catch (e) {
    if (e instanceof HostKeyChangedError) throw e
    const err = e as Error & { code?: string }
    if (err.name === 'TimeoutError' || err.name === 'AbortError') throw new TransientPlaceError(`${t.name} did not answer within ${String(timeoutMs / 1000)} s`)
    throw new TransientPlaceError(scrub(t, `${t.name} could not be reached: ${err.message || err.code || 'unknown error'}`))
  }
}

/** A WebSocket to the same place. It is open when this resolves. */
export function openSocket(t: Target, path: string, opts: { headers?: Record<string, string>; protocols?: string[] } = {}): Promise<WebSocket> {
  const base = t.url.replace(/\/+$/u, '').replace(/^http/u, 'ws')
  const address = t.socketPath ? `ws+unix:${t.socketPath}:${path}` : base + path
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(address, opts.protocols ?? [], { headers: opts.headers ?? {}, handshakeTimeout: 20_000, followRedirects: false, perMessageDeflate: false, ...(t.ca ? { ca: t.ca } : {}), ...(t.cert ? { cert: t.cert } : {}), ...(t.key ? { key: t.key } : {}) })
    const failed = (e: Error) => reject(new Error(scrub(t, `${t.name}: ${e.message}`)))
    ws.once('error', failed)
    ws.once('open', () => {
      // Frames that come before the caller listens wait.
      ws.pause()
      ws.off('error', failed)
      ws.on('error', () => {})
      resolve(ws)
    })
  })
}
