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
    expect(await r.json()).toEqual({ object: 'session', owner: 'me', role: 'user' })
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

  it('manages the service only with an admin key, and only from the page', async () => {
    const admin = 'admin-key'
    const keys = { adminKeyHashes: [`sha256:${createHash('sha256').update(admin).digest('hex')}`] }
    const open = async (at: TestServer, key: string) => {
      const r = await fetch(`${at.url}/v1/session`, { method: 'POST', headers: { origin: at.url }, body: JSON.stringify({ key }) })
      return { cookie: cookieOf(r), who: await r.json() }
    }
    const own = await startServer({}, { config: { ...config, ...keys, defaultOwner: 'me', adminOwner: 'me' } })
    const shared = await startServer({}, { config: { ...config, ...keys } })
    try {
      const { cookie, who } = await open(own, admin)
      expect(who).toEqual({ object: 'session', owner: 'me', role: 'admin' })
      const ask = (path: string, init: RequestInit = {}, c = cookie, at = own) => fetch(`${at.url}${path}`, { ...init, headers: { cookie: c, ...init.headers } })
      expect((await ask('/v1/sandboxes')).status).toBe(200)
      expect((await ask('/v1/admin/overview')).status).toBe(200)
      expect((await ask('/v1/admin/limits', { method: 'DELETE' })).status).toBe(403)
      expect((await ask('/v1/admin/limits', { method: 'DELETE', headers: { origin: 'http://evil.example' } })).status).toBe(403)
      expect((await ask('/v1/admin/limits', { method: 'DELETE', headers: { origin: own.url } })).status).toBe(200)
      // A key that was sent and is wrong is never replaced by the cookie.
      expect((await ask('/v1/admin/overview', { headers: { authorization: `Bearer ${KEY}` } })).status).toBe(401)
      const user = await open(own, KEY)
      for (const path of ['overview', 'sandboxes', 'snapshots', 'places', 'keys', 'limits']) expect((await ask(`/v1/admin/${path}`, {}, user.cookie)).status).toBe(401)
      // The admin can be a user of a service that has no default owner.
      const named = await startServer({}, { config: { ...config, ...keys, adminOwner: 'dev' } })
      try {
        const dev = await open(named, admin)
        expect(dev.who).toEqual({ object: 'session', owner: 'dev', role: 'admin' })
        const id = async (owner: string) => (await (await named.call('/v1/sandboxes', { method: 'POST', owner, body: JSON.stringify({ name: owner }) })).json() as { id: string }).id
        expect((await ask(`/v1/sandboxes/${await id('dev')}`, {}, dev.cookie, named)).status).toBe(200)
        expect((await ask(`/v1/sandboxes/${await id('alice')}`, {}, dev.cookie, named)).status).toBe(404)
      } finally { await named.close() }
      // Without one an admin manages, and has no sandboxes of their own.
      const manager = await open(shared, admin)
      expect(manager.who).toEqual({ object: 'session', owner: null, role: 'admin' })
      expect((await ask('/v1/admin/overview', {}, manager.cookie, shared)).status).toBe(200)
      expect((await ask('/v1/sandboxes', {}, manager.cookie, shared)).status).toBe(401)
    } finally { await own.close(); await shared.close() }
  })

  it('is marked Secure on an https address only', async () => {
    // A proxy in front takes the https; the page's Origin still says so.
    for (const [origin, secure] of [[s.url.replace('http:', 'https:'), true], [s.url, false]] as const) {
      expect(/; Secure/.test((await signIn(KEY, origin)).headers.get('set-cookie')!)).toBe(secure)
      expect(/; Secure/.test((await fetch(`${s.url}/v1/session`, { method: 'DELETE', headers: { origin } })).headers.get('set-cookie')!)).toBe(secure)
    }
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
