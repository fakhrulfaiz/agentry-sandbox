/** What a person sees of sandboxes they are not in: whether the computer answers, what is on the screen, and keeping one on. */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createFakeDriver } from '../src/places/drivers/fake.ts'
import { createPlaceRegistry } from '../src/places/registry.ts'
import { createSandboxService } from '../src/sandboxes.ts'
import { createMemoryStore } from '../src/store/memory.ts'
import { config, startServer, type TestServer } from './support/server.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

describe('over HTTP', () => {
  let s: TestServer
  let desktop: http.Server
  let asked: string[]
  let answer: (res: http.ServerResponse) => void
  let id: string
  beforeEach(async () => {
    s = await startServer()
    asked = []
    answer = (res) => { res.writeHead(200, { 'content-type': 'image/png' }).end(PNG) }
    desktop = http.createServer((req, res) => { asked.push(req.url ?? ''); answer(res) })
    await new Promise<void>((r) => desktop.listen(0, '127.0.0.1', r))
    s.backend.setEndpoint(`http://127.0.0.1:${String((desktop.address() as AddressInfo).port)}`)
    id = ((await (await s.call('/v1/sandboxes', { method: 'POST', body: JSON.stringify({ name: 'a' }) })).json()) as { id: string }).id
  })
  afterEach(async () => { desktop.close(); await s.close() })
  const one = async () => (await (await s.call(`/v1/sandboxes/${id}`)).json()) as Record<string, unknown>

  it('gives the picture on the screen without using, waking or starting the sandbox', async () => {
    const before = (await one()).last_used_at
    const r = await s.call(`/v1/sandboxes/${id}/screen`)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('image/png')
    expect(r.headers.get('content-security-policy')).toContain('sandbox')
    expect(Buffer.from(await r.arrayBuffer()).equals(PNG)).toBe(true)
    expect(asked).toEqual(['/screen.png'])
    expect((await one()).last_used_at).toBe(before)
    expect((await s.call(`/v1/sandboxes/${id}/screen`, { owner: 'bob' })).status).toBe(404)

    // Only a picture comes through, whatever the sandbox answers.
    answer = (res) => { res.writeHead(200, { 'content-type': 'text/html' }).end('<script>1</script>') }
    expect((await s.call(`/v1/sandboxes/${id}/screen`)).status).toBe(409)

    await s.service.stop('alice', id)
    s.backend.calls.length = 0
    asked.length = 0
    expect((await s.call(`/v1/sandboxes/${id}/screen`)).status).toBe(409)
    expect(s.backend.calls).toEqual([])
    expect(asked).toEqual([])
  })

  it('says when the computer of a sandbox does not answer, and looks again when asked', async () => {
    expect((await one()).unreachable).toBeUndefined()
    s.backend.setAvailable(false, 'no answer')
    const check = async () => (await (await s.call(`/v1/sandboxes/${id}/check`, { method: 'POST' })).json()) as Record<string, unknown>
    expect((await check()).unreachable).toMatchObject({ place: 'Local Docker', reason: 'no answer', last_seen_at: expect.any(Number) })
    // The list knows it too, without waiting for the computer.
    expect((await one()).unreachable).toBeDefined()
    expect((await s.call(`/v1/sandboxes/${id}/screen`)).status).toBe(503)
    s.backend.setAvailable(true)
    expect((await check()).unreachable).toBeUndefined()
  })

  it('keeps one running when asked', async () => {
    const put = (body: unknown) => s.call(`/v1/sandboxes/${id}/keep-running`, { method: 'PUT', body: JSON.stringify(body) })
    expect((await one()).keep_running).toBe(false)
    expect((await put({ on: 'yes' })).status).toBe(400)
    expect(await (await put({ on: true })).json()).toMatchObject({ keep_running: true })
    expect((await one()).keep_running).toBe(true)
  })
})

describe('in the service', () => {
  const setup = async (store = createMemoryStore()) => {
    let t = 1_000_000
    const backend = createFakeDriver()
    const places = await createPlaceRegistry({ store, config, local: backend, drivers: {}, now: () => t })
    const service = createSandboxService({ store, places, config, now: () => t, provision: async (_d, _i, h) => h })
    return { store, backend, places, service, pass: (minutes: number) => { t += minutes * 60_000 } }
  }

  it('neither freezes nor stops a sandbox that is kept running, and thaws one that was frozen', async () => {
    const { service, backend, pass } = await setup()
    const s = await service.create('alice', { name: 'long job' })
    pass(6)
    await service.sweepIdle()
    expect(backend.paused.has(s.id)).toBe(true)
    await service.keepRunning('alice', s.id, true)
    expect(backend.paused.has(s.id)).toBe(false)
    pass(600)
    expect(await service.sweepIdle()).toEqual([])
    expect(backend.paused.has(s.id)).toBe(false)
    await service.keepRunning('alice', s.id, false)
    // It is not stopped the moment the switch goes off.
    expect(await service.sweepIdle()).toEqual([])
    pass(31)
    expect(await service.sweepIdle()).toEqual([s.id])
  })

  it('does not call a computer unreachable for one missed answer', async () => {
    const { places, backend } = await setup()
    const place = places.default()
    await place.probe()
    backend.setAvailable(false, 'slow')
    const missed = place.probe()
    backend.setAvailable(true)
    await missed
    await new Promise((r) => setTimeout(r, 10))
    expect(place.known()?.ok).toBe(true)
    backend.setAvailable(false, 'off')
    await place.probe()
    await new Promise((r) => setTimeout(r, 10))
    expect(place.known()?.ok).toBe(false)
  })

  it('remembers when a computer last answered after the service starts again', async () => {
    const first = await setup()
    await first.places.default().probe()
    await new Promise((r) => setTimeout(r, 10))
    const again = await setup(first.store)
    again.backend.setAvailable(false, 'off')
    await again.places.default().probe()
    expect(again.places.default().known()).toMatchObject({ ok: false, reason: 'off', seenAt: 1_000_000 })
  })
})
