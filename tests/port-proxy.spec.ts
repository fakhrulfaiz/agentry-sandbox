import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startServer, type TestServer } from './support/server.ts'

let s: TestServer
let upstream: http.Server
let seen: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }[]

beforeEach(async () => {
  s = await startServer()
  seen = []
  upstream = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += String(c) })
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body })
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'a=b' }).end('<h1>hi</h1>')
    })
  })
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
  s.backend.setEndpoint(`http://127.0.0.1:${String((upstream.address() as AddressInfo).port)}`)
})
afterEach(async () => {
  await s.close()
  upstream.closeAllConnections()
  await new Promise<void>((r) => upstream.close(() => r()))
})

const create = async () => ((await (await s.call('/v1/sandboxes', { method: 'POST', body: JSON.stringify({ name: 'box' }) })).json()) as { id: string }).id

describe('port proxy', () => {
  it('relays method, path, query and body, and keeps the caller credentials from the app', async () => {
    const id = await create()
    const r = await s.call(`/v1/sandboxes/${id}/ports/8765/a/b.html?x=1`, { method: 'POST', body: '{"k":1}', headers: { cookie: 'sid=1' } })
    const text = await r.text()
    expect(r.status, text).toBe(200)
    expect(text).toBe('<h1>hi</h1>')
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/a/b.html?x=1', body: '{"k":1}' })
    expect(seen[0]!.headers.authorization).toBeUndefined()
    expect(seen[0]!.headers.cookie).toBeUndefined()
    expect(seen[0]!.headers['x-agentry-owner']).toBeUndefined()
  })

  it('keeps a trailing slash', async () => {
    const id = await create()
    await (await s.call(`/v1/sandboxes/${id}/ports/8765/dir/`)).text()
    expect(seen[0]!.url).toBe('/dir/')
  })

  it('answers 404 for another owner and 400 for a bad port', async () => {
    const id = await create()
    expect((await s.call(`/v1/sandboxes/${id}/ports/8765/`, { owner: 'bob' })).status).toBe(404)
    expect((await s.call(`/v1/sandboxes/${id}/ports/99999/`)).status).toBe(400)
    expect(seen).toHaveLength(0)
  })

  it('answers 502 port_unreachable when nothing listens', async () => {
    const id = await create()
    s.backend.setEndpoint('http://127.0.0.1:1')
    const r = await s.call(`/v1/sandboxes/${id}/ports/8765/`)
    expect(r.status).toBe(502)
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('port_unreachable')
  })
})

describe('port proxy upgrade', () => {
  it('pipes an upgraded connection to the port without credentials, and rejects bad auth before upgrading', async () => {
    const net = await import('node:net')
    const raw: string[] = []
    const echo = net.createServer((c) => {
      c.on('data', (d) => {
        raw.push(String(d))
        if (raw.length === 1) c.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n')
        else c.write(d)
      })
    })
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r))
    s.backend.setEndpoint(`http://127.0.0.1:${String((echo.address() as AddressInfo).port)}`)
    const id = await create()
    const port = Number(new URL(s.url).port)
    const open = (headers: string) => new Promise<{ text: string; sock: import('node:net').Socket }>((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () => sock.write(`GET /v1/sandboxes/${id}/ports/6080/x/y?z=1 HTTP/1.1\r\nhost: a\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: abc\r\n${headers}\r\n`))
      sock.once('data', (d) => resolve({ text: String(d), sock }))
    })
    const bad = await open('')
    expect(bad.text).toMatch(/^HTTP\/1\.1 401/)
    bad.sock.destroy()
    const ok = await open('authorization: Bearer test-key-123\r\nx-agentry-owner: alice\r\ncookie: sid=1\r\n')
    expect(ok.text).toMatch(/^HTTP\/1\.1 101/)
    expect(raw[0]).toMatch(/^GET \/x\/y\?z=1 HTTP\/1\.1/)
    expect(raw[0]).toContain('host: localhost:6080')
    expect(raw[0]).toContain('sec-websocket-key: abc')
    expect(raw[0]).not.toMatch(/authorization|cookie|x-agentry-owner/i)
    const back = new Promise<string>((r) => ok.sock.once('data', (d) => r(String(d))))
    ok.sock.write('ping')
    expect(await back).toBe('ping')
    ok.sock.destroy()
    echo.close()
  })
})
