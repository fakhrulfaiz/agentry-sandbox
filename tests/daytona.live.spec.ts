/** Runs against Daytona itself; skipped unless AGENTRY_SANDBOX_TEST_DAYTONA_KEY is set. Makes one sandbox and deletes it. */
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { daytonaFactory } from '../src/places/drivers/daytona.ts'

const key = process.env.AGENTRY_SANDBOX_TEST_DAYTONA_KEY

describe.skipIf(!key)('daytona live', () => {
  it('creates, stops, starts and deletes a sandbox', async () => {
    const config = loadConfig({ AGENTRY_SANDBOX_DATABASE_URL: 'postgres://x@localhost/x', AGENTRY_SANDBOX_API_KEYS: `sha256:${'a'.repeat(64)}`, AGENTRY_SANDBOX_SECRET: 's'.repeat(32) })
    const driver = daytonaFactory(config)({ config: { idle_minutes: 5 } } as never, { api_key: key! })
    expect(await driver.probe()).toMatchObject({ ok: true })
    const id = `sbx_live_${Date.now().toString(36)}`
    const h = await driver.create(id, 'live-test', {}, { gpuIds: [] })
    try {
      expect(await driver.status(h)).toBe('running')
      const { baseUrl, headers } = await driver.envdEndpoint(h)
      expect((await fetch(`${baseUrl}/health`, { headers: headers! })).status).toBe(204)
      await driver.stop(h)
      expect(await driver.status(h)).toBe('stopped')
      const again = await driver.start(id, h, {}, { gpuIds: [] })
      expect(await driver.status(again)).toBe('running')
    } finally {
      await driver.destroy(id, h, { keepWorkspace: false })
    }
    expect(await driver.status(h)).toBe('missing')
  }, 20 * 60_000)
})
