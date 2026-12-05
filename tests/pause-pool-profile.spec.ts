import { describe, expect, it } from 'vitest'
import { loadConfig, ConfigError } from '../src/config.ts'
import { profileVolumeName } from '../src/places/drivers/docker.ts'
import { createFakeDriver } from '../src/places/drivers/fake.ts'
import { createPlaceRegistry } from '../src/places/registry.ts'
import { createSandboxService, POOL_OWNER } from '../src/sandboxes.ts'
import { createMemoryStore } from '../src/store/memory.ts'

const base = { AGENTRY_SANDBOX_DATABASE_URL: 'postgres://x@localhost/x', AGENTRY_SANDBOX_API_KEYS: `sha256:${'a'.repeat(64)}`, AGENTRY_SANDBOX_SECRET: 's'.repeat(32) }
const IMAGE = 'ghcr.io/example/desktop:1'
const noBootstrap = async (_d: unknown, _i: string, h: Record<string, string>) => h

async function setup(env: Record<string, string> = {}) {
  let t = 1_000_000
  const config = loadConfig({ ...base, ...env })
  const store = createMemoryStore()
  const backend = createFakeDriver()
  const places = await createPlaceRegistry({ store, config, local: backend, drivers: {} })
  const service = createSandboxService({ store, places, config, now: () => t, provision: noBootstrap })
  return { store, backend, service, advance: (ms: number) => { t += ms } }
}

describe('freeze when idle', () => {
  it('freezes after the pause time, thaws on an envd call, stops after the idle time', async () => {
    const { backend, service, advance } = await setup()
    const s = await service.create('alice', { name: 'box' })
    advance(6 * 60_000)
    expect(await service.sweepIdle()).toEqual([])
    expect(backend.paused.has(s.id)).toBe(true)
    // Still running as far as the API is concerned.
    expect((await service.get('alice', s.id)).state).toBe('running')
    await service.endpoint('alice', s.id)
    expect(backend.paused.has(s.id)).toBe(false)
    expect((await service.get('alice', s.id)).handle.paused).toBeUndefined()
    // Frozen again, then the idle time passes: stopped.
    advance(6 * 60_000)
    await service.sweepIdle()
    expect(backend.paused.has(s.id)).toBe(true)
    advance(30 * 60_000)
    expect(await service.sweepIdle()).toEqual([s.id])
    expect(backend.paused.has(s.id)).toBe(false)
    expect((await service.get('alice', s.id)).state).toBe('stopped')
  })

  it('does not freeze a sandbox in use, or when turned off', async () => {
    const off = await setup({ AGENTRY_SANDBOX_PAUSE_MINUTES: '0' })
    const a = await off.service.create('alice', { name: 'a' })
    off.advance(10 * 60_000)
    await off.service.sweepIdle()
    expect(off.backend.paused.has(a.id)).toBe(false)
    const { backend, service, advance } = await setup()
    const b = await service.create('alice', { name: 'b' })
    const end = service.beginUse(b.id)
    advance(10 * 60_000)
    await service.sweepIdle()
    expect(backend.paused.has(b.id)).toBe(false)
    end()
  })
})

describe('warm pool', () => {
  const env = { AGENTRY_SANDBOX_WARM_POOL: `${IMAGE}=1` }

  it('parses image=count and rejects nonsense', () => {
    expect(loadConfig({ ...base, ...env }).warmPool).toEqual([{ image: IMAGE, count: 1 }])
    expect(() => loadConfig({ ...base, AGENTRY_SANDBOX_WARM_POOL: 'nocount' })).toThrow(ConfigError)
  })

  it('fills the pool, a matching create claims it, the pool refills', async () => {
    const { store, backend, service } = await setup(env)
    await service.refillPool()
    const pooled = (await store.sandboxes.listAll()).filter((r) => r.owner === POOL_OWNER)
    expect(pooled).toHaveLength(1)
    expect(pooled[0]!.state).toBe('stopped')
    // Pool entries are no one's: not listed, not counted.
    expect(await service.list('alice')).toEqual([])
    const made = backend.calls.filter((c) => c.startsWith('create ')).length

    const s = await service.create('alice', { name: 'desk', template: { image: IMAGE, env: { A: '1' }, network: false } })
    expect(s.id).toBe(pooled[0]!.id)
    expect(s).toMatchObject({ owner: 'alice', name: 'desk', state: 'running', template: { image: IMAGE, env: { A: '1' }, network: false } })
    expect(backend.calls).toContain(`claim ${s.id} alice`)
    expect((await service.list('alice')).map((r) => r.id)).toEqual([s.id])
    await service.refillPool()
    expect(backend.calls.filter((c) => c.startsWith('create ')).length).toBe(made + 1)
    expect((await store.sandboxes.listAll()).filter((r) => r.owner === POOL_OWNER)).toHaveLength(1)
    // Reconcile agrees with the store after a claim.
    expect((await service.reconcile()).missing).toEqual([])
    expect((await service.get('alice', s.id)).state).toBe('running')
  })

  it('creates normally when the template differs, or a profile key is given', async () => {
    const { backend, service } = await setup(env)
    await service.refillPool()
    const a = await service.create('alice', { name: 'a', template: { image: IMAGE, packages: ['jq'] } })
    await service.stop('alice', a.id)
    const b = await service.create('alice', { name: 'b', template: { image: IMAGE, profileKey: 'bot-1' } })
    await service.stop('alice', b.id)
    const c = await service.create('alice', { name: 'c' })
    expect(backend.calls.filter((x) => x.startsWith('claim'))).toEqual([])
    expect([a, b, c].every((r) => r.state === 'running')).toBe(true)
    expect(b.template.profileKey).toBe('bot-1')
  })

  it('does not claim an entry made from an older build of the image', async () => {
    const { store, backend, service } = await setup(env)
    await service.refillPool()
    const old = (await store.sandboxes.listAll()).find((r) => r.owner === POOL_OWNER)!
    backend.setImageId('img-2')
    const s = await service.create('alice', { name: 'desk', template: { image: IMAGE } })
    expect(s.id).not.toBe(old.id)
    await service.refillPool()
    expect(await store.sandboxes.getAny(old.id)).toBeUndefined()
  })
})

describe('profile volume', () => {
  it('is stable for one owner and key and differs across owners and keys', () => {
    expect(profileVolumeName('alice', 'bot-1')).toBe(profileVolumeName('alice', 'bot-1'))
    expect(profileVolumeName('alice', 'bot-1')).not.toBe(profileVolumeName('bob', 'bot-1'))
    expect(profileVolumeName('alice', 'bot-1')).not.toBe(profileVolumeName('alice', 'bot-2'))
    expect(profileVolumeName('alice', 'bot-1')).toMatch(/^agentry-profile-[0-9a-f]{16}$/)
  })
})
