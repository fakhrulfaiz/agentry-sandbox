/** The page's cookie: what it opens, and what it must never open. */
import { createHash } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { config, KEY, startServer, type TestServer } from './support/server.ts'

describe('the session of the page', () => {
  let s: TestServer
  let app: http.Server
  let id: string
  let seen: http.IncomingHttpHeaders = {}
  beforeAll(async () => {
    s = await startServer({}, { config: { ...config, defaultOwner: 'me' } })
    app = http.createServer((req, res) => { seen = req.headers; res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'agentry_sandbox=x', 'content-security-policy': 'script-src *' }).end('<script>1</script>') })
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r))
    s.backend.setEndpoint(`http://127.0.0.1:${String((app.address() as AddressInfo).port)}`)
    id = (await (await s.call('/v1/sandboxes', { method: 'POST', owner: 'me', body: JSON.stringify({ name: 'a' }) })).json() as { id: string }).id
  })
  afterAll(async () => { app.close(); await s.close() })

  const signIn = (key: string, origin: string | null = s.url) => fetch(`${s.url}/v1/session`, { method: 'POST', headers: origin === null ? {} : { origin }, body: JSON.stringify({ key }) })
  const cookieOf = (r: Response) => r.headers.get('set-cookie')!.split(';')[0]!
  const as = (cookie: string, path: string, init: RequestInit = {}) => fetch(`${s.url}${path}`, { ...init, headers: { cookie, ...init.headers } })

  it('signs in with a key, only from the page itself, and keeps the cookie from scripts and other sites', async () => {
    expect((await signIn('wrong')).status).toBe(401)
    expect((await signIn(KEY, 'http://evil.example')).status).toBe(403)
    expect((await signIn(KEY, null)).status).toBe(403)
    const r = await signIn(KEY)
    expect(await r.json()).toEqual({ object: 'session', owner: 'me' })
    expect(r.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Strict/)
    expect(r.headers.get('set-cookie')).not.toContain(KEY)
    const c = cookieOf(r)
    expect((await as(c, '/v1/sandboxes')).status).toBe(200)
    expect((await as(`${c}x`, '/v1/sandboxes')).status).toBe(401)
    expect((await as(c, '/v1/admin/overview')).status).not.toBe(200)
  })

  it('changes nothing without the Origin of the page', async () => {
    const c = cookieOf(await signIn(KEY))
    const post = (origin?: string) => as(c, `/v1/sandboxes/${id}/start`, { method: 'POST', headers: origin ? { origin } : {} })
    expect((await post()).status).toBe(403)
    expect((await post('null')).status).toBe(403)
    expect((await post(s.url)).status).toBe(200)
  })

  it('reaches only the ports of the screen, and what a sandbox answers there is inert', async () => {
    const c = cookieOf(await signIn(KEY))
    expect((await as(c, `/v1/sandboxes/${id}/ports/3000/`)).status).toBe(403)
    for (const path of ['ports/6081/x', 'envd/files?path=x']) {
      const r = await as(c, `/v1/sandboxes/${id}/${path}`)
      expect(r.status).toBe(200)
      expect(r.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
      expect(r.headers.get('set-cookie')).toBeNull()
      expect(seen.cookie).toBeUndefined()
    }
    // A key is not limited this way.
    const r = await s.call(`/v1/sandboxes/${id}/ports/3000/`, { owner: 'me' })
    expect(r.headers.get('content-security-policy')).toBe('script-src *')
  })

  it('opens a socket only from the page, and only to the screen', async () => {
    const c = cookieOf(await signIn(KEY))
    const status = (port: number, origin: string) => new Promise<number>((resolve, reject) => {
      const req = http.request(`${s.url}/v1/sandboxes/${id}/ports/${String(port)}/`, { headers: { cookie: c, origin, connection: 'Upgrade', upgrade: 'websocket' } }, (res) => { resolve(res.statusCode ?? 0); res.resume() })
      req.on('error', reject).end()
    })
    expect(await status(6080, 'http://evil.example')).toBe(403)
    expect(await status(3000, s.url)).toBe(403)
    expect(await status(6080, s.url)).toBe(200) // the stand-in answers without upgrading
  })

  it('ends when its key is revoked', async () => {
    const admin = 'admin-key'
    const own = await startServer({}, { config: { ...config, adminKeyHashes: [`sha256:${createHash('sha256').update(admin).digest('hex')}`] } })
    const manage = (path: string, init: RequestInit = {}) => fetch(`${own.url}/v1/admin/keys${path}`, { ...init, headers: { authorization: `Bearer ${admin}` } })
    const open = (key: string) => fetch(`${own.url}/v1/session`, { method: 'POST', headers: { origin: own.url }, body: JSON.stringify({ key }) })
    try {
      const made = (await (await manage('', { method: 'POST', body: JSON.stringify({ name: 'laptop', owner: 'bob' }) })).json()) as { id: string; key: string }
      const c = cookieOf(await open(made.key))
      const list = () => fetch(`${own.url}/v1/sandboxes`, { headers: { cookie: c } })
      expect((await list()).status).toBe(200)
      // A service key names any owner, so without a default owner nobody signs in with it.
      expect((await open(KEY)).status).toBe(401)
      expect((await manage(`/${made.id}`, { method: 'DELETE' })).ok).toBe(true)
      expect((await list()).status).toBe(401)
    } finally { await own.close() }
  })
})
