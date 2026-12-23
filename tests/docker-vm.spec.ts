import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createNetworkGuard } from '../src/backends/network-guard.ts'
import { loadConfig } from '../src/config.ts'
import { createEnvdClient } from '../src/envd/client.ts'
import { runInEnvd } from '../src/envd/run.ts'
import { envdToken } from '../src/envd/token.ts'
import { bootstrap } from '../src/places/bootstrap.ts'
import type { Handle } from '../src/places/driver.ts'
import { createDockerDriver, dockerDshRuntime } from '../src/places/drivers/docker.ts'
import type { TemplateSpec } from '../src/store/types.ts'
import { docker, dockerAvailable } from './support/docker.ts'

const cfg = loadConfig({ AGENTRY_SANDBOX_DATABASE_URL: 'postgres://x@localhost/x', AGENTRY_SANDBOX_API_KEYS: `sha256:${'a'.repeat(64)}`, AGENTRY_SANDBOX_SECRET: 's'.repeat(32) })
const OWNER = `test-vm-${randomBytes(4).toString('hex')}`
const guard = createNetworkGuard(docker(), cfg)
const driver = createDockerDriver(cfg, guard)
if (dockerAvailable) await driver.discoverGpus!()
const probed = dockerAvailable ? await driver.probe() : { ok: false as const, reason: '' }
const kvm = probed.ok && probed.vm === true

describe.skipIf(!kvm)('full virtual machines (needs KVM)', () => {
  const spec: TemplateSpec = { isolation: 'vm', workspacePath: '/my work', resources: { cpus: 2, memoryMb: 1024 } }
  const id = `sbx_test${randomBytes(14).toString('hex')}`
  const opts = { secret: cfg.secret, dshRuntime: dockerDshRuntime(cfg), startTimeoutMs: cfg.startTimeoutMs, dshRef: cfg.dshRuntimeImage }
  const stages: string[] = []
  const ctx = { gpuIds: [], progress: (p: { stage: string }) => void stages.push(p.stage) }
  let handle: Handle
  const sh = async (script: string, user = 'agent') => (await runInEnvd(createEnvdClient({ ...(await driver.envdEndpoint(handle)), accessToken: envdToken(cfg.secret, id) }), user, script, { cwd: '/my work', timeoutMs: 60_000 })).stdout.trim()

  beforeAll(async () => {
    handle = await bootstrap(driver, id, await driver.create(id, OWNER, spec, ctx), spec, opts)
  }, 180_000)
  afterAll(async () => {
    await driver.destroy(id, handle ?? {}, { keepWorkspace: false })
    await guard.removeOwnerNetwork!(OWNER)
  })

  it('has its own kernel and the memory it was given, and its container has no rights', async () => {
    expect(await sh('uname -r')).not.toBe((await docker().info() as { KernelVersion: string }).KernelVersion)
    expect(await sh('whoami; sudo -n whoami; stat -c %U . /opt/agentry/envd; nproc')).toBe('agent\nroot\nagent\nroot\n2')
    expect(Number(await sh("awk '/MemTotal/{print $2}' /proc/meminfo"))).toBeLessThan(1024 * 1024)
    const { HostConfig: host, Mounts: mounts } = await docker().getContainer(handle.containerId!).inspect()
    expect(host).toMatchObject({ Privileged: false, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'] })
    expect(host.CapAdd ?? []).toEqual([])
    expect(host.Devices).toHaveLength(1)
    expect(mounts.find((m) => m.Destination === '/base')?.RW).toBe(false)
  })

  it('reaches the internet but not the network of the host', async () => {
    const get = (url: string) => `curl -s -o /dev/null --max-time 10 --retry 2 --retry-connrefused -w '%{http_code}' ${url} || true`
    expect(await sh(get('https://example.com'))).toBe('200')
    expect(await sh(get('http://169.254.169.254/').replace('10 --retry 2', '3'))).toBe('000')
    const gateway = (await docker().getNetwork(handle.network!).inspect()).IPAM!.Config![0]!.Gateway!
    expect(await sh(`(exec 3<>/dev/tcp/${gateway}/22) 2>&1 | grep -q refused && echo open; timeout 3 bash -c 'exec 3<>/dev/tcp/${gateway}/80' 2>/dev/null && echo open; echo done`)).toBe('done')
  })

  it('a port in it can be reached through the service', async () => {
    await sh('cd /tmp && (setsid python3 -m http.server 8123 --bind 127.0.0.1 >/dev/null 2>&1 &); for i in $(seq 50); do (exec 3<>/dev/tcp/127.0.0.1/8123) 2>/dev/null && break; sleep 0.1; done')
    const stream = await driver.portConnect!(handle, 8123)
    stream.write('GET / HTTP/1.0\r\n\r\n')
    const [first] = (await once(stream, 'data')) as [Buffer]
    expect(first.toString()).toContain('200 OK')
    stream.destroy()
  })

  it('freezes, and keeps everything when stopped and started', async () => {
    await sh('echo mine > a; echo changed | sudo tee /etc/changed')
    await driver.pause!(handle)
    await driver.resume!(handle)
    expect(await sh('cat a')).toBe('mine')
    await driver.stop(handle)
    expect(await driver.status(handle)).toBe('stopped')
    // It shut down by itself: killed by Docker it would be 137.
    expect((await docker().getContainer(handle.containerId!).inspect()).State.ExitCode).toBe(0)
    handle = await bootstrap(driver, id, await driver.start(id, handle, spec, ctx), spec, opts)
    expect(await sh('cat a /etc/changed')).toBe('mine\nchanged')
  })

  it('a reset keeps the files and nothing else', async () => {
    await driver.destroy(id, handle, { keepWorkspace: true })
    handle = await bootstrap(driver, id, await driver.create(id, OWNER, spec, ctx), spec, opts)
    expect(await sh('cat a; ls /etc/changed 2>/dev/null; echo end')).toBe('mine\nend')
  })
})
