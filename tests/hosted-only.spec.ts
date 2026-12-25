/** `AGENTRY_SANDBOX_HOSTED_ONLY`: a service for places of others, without this computer's Docker (the Agentry desktop app runs one). */
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { createFakeDriver } from '../src/places/drivers/fake.ts'
import { createPlaceRegistry } from '../src/places/registry.ts'
import { createMemoryStore } from '../src/store/memory.ts'

const env = { AGENTRY_SANDBOX_DATABASE_URL: 'sqlite::memory:', AGENTRY_SANDBOX_API_KEYS: `sha256:${'a'.repeat(64)}`, AGENTRY_SANDBOX_SECRET: 's'.repeat(32), DOCKER_HOST: 'unix:///var/run/docker.sock' }
const place = (id: string, enabled: boolean) => ({ id, name: id, kind: 'e2b', config: {}, secrets: null, enabled, isDefault: false, maxRunning: null, gpus: null, createdAt: 1, updatedAt: 1 })

describe('hosted only', () => {
  it('never points at the Docker of this computer', () => {
    expect(loadConfig(env).docker.host).toBe('unix:///var/run/docker.sock')
    expect(loadConfig({ ...env, AGENTRY_SANDBOX_HOSTED_ONLY: 'on' }).docker.host).toBe('tcp://127.0.0.1:1')
  })

  it('new sandboxes go to the first place that is on, when the local one is off', async () => {
    const store = createMemoryStore()
    const places = await createPlaceRegistry({ store, config: loadConfig(env), local: createFakeDriver(), drivers: { e2b: () => createFakeDriver() } })
    await store.places.insert(place('off', false))
    await store.places.insert(place('mine', true))
    await places.reload()
    expect(places.default().id).toBe('local')
    await store.places.insert(place('local', false))
    await places.reload()
    expect(places.default().id).toBe('mine')
  })
})
