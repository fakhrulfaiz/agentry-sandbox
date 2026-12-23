/** What a sandbox must do on every kind of place, through the service itself. */
import http from 'node:http'
import { expect } from 'vitest'
import { loadConfig } from '../../src/config.ts'
import { sealSecrets } from '../../src/crypto/secrets.ts'
import { createEnvdClient } from '../../src/envd/client.ts'
import { runInEnvd } from '../../src/envd/run.ts'
import { createFakeDriver } from '../../src/places/drivers/fake.ts'
import { createPlaceRegistry, type DriverFactory } from '../../src/places/registry.ts'
import { createSandboxService } from '../../src/sandboxes.ts'
import { createMemoryStore } from '../../src/store/memory.ts'
import type { TemplateSpec } from '../../src/store/types.ts'

export const config = loadConfig({ AGENTRY_SANDBOX_DATABASE_URL: 'postgres://x@localhost/x', AGENTRY_SANDBOX_API_KEYS: `sha256:${'a'.repeat(64)}`, AGENTRY_SANDBOX_SECRET: 's'.repeat(32), AGENTRY_SANDBOX_DSH_RUNTIME_IMAGE: 'none' })

export async function serviceWith(kind: string, factory: DriverFactory, cfg: Record<string, unknown>, secrets: Record<string, string> = {}) {
  const store = createMemoryStore()
  await store.places.insert({ id: 'place_x', name: 'X', kind, config: cfg, secrets: sealSecrets(config.secret, secrets), enabled: true, isDefault: false, maxRunning: null, gpus: null, createdAt: 1, updatedAt: 1 })
  const places = await createPlaceRegistry({ store, config, local: createFakeDriver(), drivers: { [kind]: factory } })
  const service = createSandboxService({ store, places, config })
  const driver = places.get('place_x')!.driver
  const run = async (id: string, script: string, user = 'agent') => {
    const ep = await service.endpoint('alice', id)
    try {
      const r = await runInEnvd(createEnvdClient({ baseUrl: ep.baseUrl, accessToken: ep.token, ...(ep.headers ? { headers: ep.headers } : {}) }), user, script, { cwd: '/workspace' })
      return (r.stdout + r.stderr).trim()
    } finally {
      ep.release?.()
    }
  }
  return { store, places, service, driver, run }
}

export async function wholeStory(on: Awaited<ReturnType<typeof serviceWith>>, template: TemplateSpec = {}): Promise<void> {
  const { service, driver, run, store } = on
  expect(await driver.probe()).toMatchObject({ ok: true })
  const s = await service.create('alice', { name: 'box', place: 'place_x', template })
  try {
    expect(s.error).toBeNull()
    expect(await run(s.id, 'whoami; echo kept > a.txt; sudo id -u')).toBe('agent\n0')
    // Nobody gets in without the sandbox's token.
    const { handle } = (await store.sandboxes.getAny(s.id))!
    const open = await driver.envdEndpoint({ ...handle })
    const answer = await fetch(`${open.baseUrl}/files?path=/etc/passwd&username=root`, { headers: open.headers ?? {} })
    expect(answer.status).toBe(401)
    open.release?.()

    await service.stop('alice', s.id)
    expect(await driver.status(handle)).toBe('stopped')
    expect(await run(s.id, 'cat a.txt; sudo id -u')).toBe('kept\n0')

    // A port of a program inside.
    await run(s.id, `perl -MIO::Socket::INET -e 'exit if fork; close STDOUT; close STDERR; $s=IO::Socket::INET->new(LocalAddr=>"127.0.0.1",LocalPort=>8123,Listen=>5,ReuseAddr=>1); while($c=$s->accept){ while(<$c>){last if /^\\r?$/} print $c "HTTP/1.0 200 OK\\r\\n\\r\\nhello from inside"; close $c }'; sleep 1`)
    const socket = await service.portConnect('alice', s.id, 8123)
    expect(await new Promise<string>((resolve, reject) => {
      http.get({ path: '/', createConnection: () => socket as never }, (r) => { let t = ''; r.on('data', (c: Buffer) => { t += c.toString() }); r.on('end', () => resolve(t)) }).on('error', reject)
    })).toBe('hello from inside')

    expect((await driver.listManaged()).map((m) => m.id)).toContain(s.id)
  } finally {
    await service.destroy('alice', s.id)
  }
  expect((await driver.listManaged()).map((m) => m.id)).not.toContain(s.id)
}
