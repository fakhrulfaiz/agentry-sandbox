import http from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { createEnvdClient } from '../src/envd/client.ts'
import { runInEnvd } from '../src/envd/run.ts'
import { sealSecrets } from '../src/crypto/secrets.ts'
import { daytonaFactory } from '../src/places/drivers/daytona.ts'
import { createFakeDriver } from '../src/places/drivers/fake.ts'
import { createPlaceRegistry, type PlaceRegistry } from '../src/places/registry.ts'
import { createSandboxService, PlaceUnavailableError, type SandboxService } from '../src/sandboxes.ts'
import { createMemoryStore } from '../src/store/memory.ts'
import type { PlaceRecord, Store } from '../src/store/types.ts'
import { dockerAvailable } from './support/docker.ts'
import { startFakeDaytona, type FakeDaytona } from './support/fake-daytona.ts'

const config = loadConfig({ AGENTRY_SANDBOX_DATABASE_URL: 'postgres://x@localhost/x', AGENTRY_SANDBOX_API_KEYS: `sha256:${'a'.repeat(64)}`, AGENTRY_SANDBOX_SECRET: 's'.repeat(32), AGENTRY_SANDBOX_DSH_RUNTIME_IMAGE: 'none' })
const IMAGE = 'debian:bookworm-slim'
const record = (cfg: Record<string, unknown>): PlaceRecord => ({ id: 'place_day', name: 'Daytona', kind: 'daytona', config: cfg, secrets: null, enabled: true, isDefault: false, maxRunning: null, gpus: null, createdAt: 1, updatedAt: 1 })

describe.skipIf(!dockerAvailable)('daytona places', () => {
  let fake: FakeDaytona
  let store: Store
  let places: PlaceRegistry
  let service: SandboxService
  beforeAll(async () => {
    fake = await startFakeDaytona()
    store = createMemoryStore()
    await store.places.insert({ ...record({ api_url: fake.url, image: IMAGE }), secrets: sealSecrets(config.secret, { api_key: fake.apiKey }) })
    places = await createPlaceRegistry({ store, config, local: createFakeDriver(), drivers: { daytona: daytonaFactory(config, { pollMs: 20 }) } })
    service = createSandboxService({ store, places, config })
  })
  afterAll(() => fake.close())

  const inside = async (id: string, script: string) => {
    const ep = await service.endpoint('alice', id)
    return (await runInEnvd(createEnvdClient({ baseUrl: ep.baseUrl, accessToken: ep.token, headers: ep.headers! }), 'agent', script, { cwd: '/workspace' })).stdout.trim()
  }

  it('makes a computer that runs commands, keeps its files over a stop, and lets a port through', async () => {
    const s = await service.create('alice', { name: 'box', place: 'place_day', template: { resources: { cpus: 1.5, memoryMb: 1500 } } })
    expect(fake.calls.find((c) => c.call === 'POST /sandbox')!.body).toMatchObject({ buildInfo: { dockerfileContent: `FROM ${IMAGE}\nUSER root\n` }, cpu: 2, memory: 2, public: false, autoStopInterval: 60, networkBlockAll: false, labels: { 'agentry.sandbox.id': s.id, 'agentry.sandbox.owner': 'alice' } })
    expect(await inside(s.id, 'whoami; echo kept > a.txt')).toBe('agent')

    // The token opens the whole sandbox: sealed, and nowhere in what the service shows.
    const [box] = [...fake.boxes.values()]
    const kept = (await store.sandboxes.getAny(s.id))!
    expect(JSON.stringify({ ...kept, handleSecrets: null })).not.toContain(box!.token)
    expect((await fetch(`${box!.previewUrl}/health`)).status).toBe(401)

    const old = box!.token
    await service.stop('alice', s.id)
    expect(box!.state).toBe('stopped')
    expect(await inside(s.id, 'cat a.txt')).toBe('kept')
    expect(box!.token).not.toBe(old)

    // A web server inside, reached through envd.
    await inside(s.id, `cat > srv.sh <<'X'\nwhile read -r l; do [ "$l" = $'\\r' ] && break; done; printf 'HTTP/1.0 200 OK\\r\\n\\r\\nhello from inside'\nX\nsudo apt-get update -qq >/dev/null && sudo apt-get install -y -qq socat >/dev/null; setsid socat TCP-LISTEN:8123,bind=127.0.0.1,fork,reuseaddr EXEC:'bash srv.sh' >/dev/null 2>&1 & sleep 1`)
    const socket = await service.portConnect('alice', s.id, 8123)
    const answer = await new Promise<string>((resolve, reject) => {
      http.get({ path: '/', createConnection: () => socket as never }, (r) => { let t = ''; r.on('data', (c: Buffer) => { t += c.toString() }); r.on('end', () => resolve(t)) }).on('error', reject)
    })
    expect(answer).toBe('hello from inside')
    await expect(service.portConnect('alice', s.id, 8124)).rejects.toThrow('nothing answers on port 8124')

    await service.sweepIdle()
    expect(fake.calls.some((c) => c.call === `POST /sandbox/${box!.id}/last-activity`)).toBe(true)
    await service.setNetwork('alice', s.id, { network: 'off' })
    expect(box!.networkBlockAll).toBe(true)

    expect(await service.reconcile()).toMatchObject({ adopted: [s.id], missing: [] })
    await service.destroy('alice', s.id)
    expect(fake.boxes.size).toBe(0)
  }, 120_000)

  it('leaves nothing behind when it cannot be set up, and never shows the key', async () => {
    const broken = daytonaFactory(config, { pollMs: 20, envdBinary: async () => { throw new Error('no envd here') } })(record({ api_url: fake.url, image: IMAGE }), { api_key: fake.apiKey })
    await expect(broken.create('sbx_x', 'alice', {}, { gpuIds: [] })).rejects.toThrow('no envd here')
    expect(fake.boxes.size).toBe(0)

    const driver = places.get('place_day')!.driver
    fake.failNext(403)
    const said = await driver.listManaged().then(() => '', (e: Error) => e.message)
    expect(said).toContain('403')
    expect(said).not.toContain(fake.apiKey)
    fake.failNext(429, { 'retry-after': '7' })
    await expect(service.create('alice', { name: 'busy', place: 'place_day' })).rejects.toBeInstanceOf(PlaceUnavailableError)
    expect(await daytonaFactory(config)(record({ api_url: fake.url }), { api_key: 'wrong' }).probe()).toEqual({ ok: false, reason: 'Daytona refused the API key' })
  }, 60_000)

  it('finds its sandboxes on every page, also one whose making was cut off', async () => {
    const driver = places.get('place_day')!.driver
    await driver.create('sbx_a', 'alice', {}, { gpuIds: [] })
    await driver.create('sbx_b', 'bob', {}, { gpuIds: [] })
    expect((await driver.listManaged()).map((m) => [m.id, m.owner])).toEqual([['sbx_a', 'alice'], ['sbx_b', 'bob']])
    await driver.destroy('sbx_a', {}, { keepWorkspace: false })
    await driver.destroy('sbx_b', {}, { keepWorkspace: false })
    expect(fake.boxes.size).toBe(0)
  }, 60_000)

  it('refuses settings that would send the key somewhere unsafe', () => {
    const make = (cfg: Record<string, unknown>, secrets: Record<string, string> = { api_key: 'k' }) => () => daytonaFactory(config)(record(cfg), secrets)
    expect(make({}, {})).toThrow('api_key is required')
    expect(make({ api_url: 'http://example.com' })).toThrow('https')
    expect(make({ image: 'a\nRUN evil' })).toThrow('image is not valid')
    expect(make({ idle_minutes: 0 })).toThrow('idle_minutes')
    expect(make({})).not.toThrow()
  })
})
