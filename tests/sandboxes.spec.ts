import { describe, expect, it } from 'vitest'
import { createFakeDriver } from '../src/places/drivers/fake.ts'
import { createPlaceRegistry } from '../src/places/registry.ts'
import { loadConfig } from '../src/config.ts'
import { envdToken } from '../src/envd/token.ts'
import { BackendUnavailableError, createSandboxService, NotFoundError, PlaceDisabledError, PlaceUnavailableError } from '../src/sandboxes.ts'
import { createMemoryStore } from '../src/store/memory.ts'

const config = loadConfig({ AGENTRY_SANDBOX_DATABASE_URL: 'postgres://x@localhost/x', AGENTRY_SANDBOX_API_KEYS: `sha256:${'a'.repeat(64)}`, AGENTRY_SANDBOX_SECRET: 's'.repeat(32) })

const noBootstrap = async (_d: unknown, _i: string, h: Record<string, string>) => h

function setup() {
  return setupWith(config)
}

async function setupWith(cfg: typeof config) {
  let t = 1_000_000
  const store = createMemoryStore()
  const backend = createFakeDriver()
  const places = await createPlaceRegistry({ store, config: cfg, local: backend, drivers: {} })
  const service = createSandboxService({ store, places, config: cfg, now: () => t, provision: noBootstrap })
  return { store, backend, places, service, advance: (ms: number) => { t += ms } }
}

describe('sandbox service', () => {
  it('create snapshots the template and records running', async () => {
    const { store, service } = await setup()
    const tpl = { id: `tpl_${'1'.repeat(32)}`, owner: 'alice', name: 'py', spec: { image: 'python:3.13', packages: ['jq'] }, createdAt: 1, updatedAt: 1 }
    await store.templates.insert(tpl)
    const s = await service.create('alice', { name: 'box', templateId: tpl.id })
    expect(s.id).toMatch(/^sbx_[0-9a-f]{32}$/)
    expect(s).toMatchObject({ state: 'running', templateId: tpl.id, template: { image: 'python:3.13', packages: ['jq'] }, backend: 'local' })
    // A later template edit does not change the sandbox's snapshot.
    await store.templates.update(tpl.id, 'alice', { spec: { image: 'node:24' } })
    expect((await service.get('alice', s.id)).template.image).toBe('python:3.13')
  })

  it('two concurrent starts start once', async () => {
    const { backend, service } = await setup()
    const s = await service.create('alice', { name: 'box' })
    await service.stop('alice', s.id)
    backend.calls.length = 0
    const [a, b] = await Promise.all([service.start('alice', s.id), service.endpoint('alice', s.id)])
    expect(backend.calls.filter((c) => c.startsWith('start')).length).toBe(1)
    expect(a.state).toBe('running')
    expect(b.token).toBe(envdToken(config.secret, s.id))
  })

  it('sweepIdle stops sandboxes idle past idleStopMinutes and leaves recently touched ones', async () => {
    const { service, advance } = await setup()
    const idle = await service.create('alice', { name: 'idle' })
    const busy = await service.create('alice', { name: 'busy' })
    advance(29 * 60_000)
    await service.touch('alice', busy.id)
    advance(2 * 60_000)
    expect(await service.sweepIdle()).toEqual([idle.id])
    expect((await service.get('alice', idle.id)).state).toBe('stopped')
    expect((await service.get('alice', busy.id)).state).toBe('running')
  })

  it('reset keeps or wipes the workspace and re-provisions', async () => {
    const { backend, service } = await setup()
    const s = await service.create('alice', { name: 'box', template: { setupCommands: ['echo hi'] } })
    backend.calls.length = 0
    await service.reset('alice', s.id, { keepWorkspace: true })
    expect(backend.calls).toEqual([`destroy ${s.id} keep=true`, `create ${s.id}`])
    await service.reset('alice', s.id, { keepWorkspace: false })
    expect(backend.calls).toContain(`destroy ${s.id} keep=false`)
    expect((await service.get('alice', s.id)).state).toBe('running')
  })

  it('reconcile adopts labelled containers with records, marks records without containers missing, reports unknown ones', async () => {
    const { backend, service } = await setup()
    const kept = await service.create('alice', { name: 'kept' })
    const lost = await service.create('alice', { name: 'lost' })
    backend.forget(lost.id)
    backend.adoptForeign('sbx_unknown', 'bob')
    const r = await service.reconcile()
    expect(r).toEqual({ adopted: [kept.id], missing: [lost.id], unknown: ['sbx_unknown'] })
    expect(await service.get('alice', lost.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('missing') })
  })

  it('another owner gets NotFoundError', async () => {
    const { service } = await setup()
    const s = await service.create('alice', { name: 'box' })
    await expect(service.get('bob', s.id)).rejects.toBeInstanceOf(NotFoundError)
    await expect(service.endpoint('bob', s.id)).rejects.toBeInstanceOf(NotFoundError)
    await expect(service.destroy('bob', s.id)).rejects.toBeInstanceOf(NotFoundError)
    await expect(service.create('bob', { name: 'x', templateId: `tpl_${'9'.repeat(32)}` })).rejects.toBeInstanceOf(NotFoundError)
  })

  it('a failed start records state failed with the reason', async () => {
    const { backend, service } = await setup()
    const s = await service.create('alice', { name: 'box' })
    await service.stop('alice', s.id)
    backend.failNextStart('envd did not become healthy')
    await expect(service.start('alice', s.id)).rejects.toThrow('envd did not become healthy')
    expect(await service.get('alice', s.id)).toMatchObject({ state: 'failed', error: 'envd did not become healthy' })
  })

  it('an unavailable backend refuses with BackendUnavailableError', async () => {
    const { backend, service } = await setup()
    backend.setAvailable(false, 'Docker is not reachable')
    await expect(service.create('alice', { name: 'box' })).rejects.toBeInstanceOf(BackendUnavailableError)
  })

  it('destroy removes the record and the sandbox', async () => {
    const { backend, service } = await setup()
    const s = await service.create('alice', { name: 'box' })
    await service.destroy('alice', s.id)
    expect(backend.calls).toContain(`destroy ${s.id} keep=false`)
    await expect(service.get('alice', s.id)).rejects.toBeInstanceOf(NotFoundError)
  })
})

describe('review fixes', () => {
  it('destroy during provisioning waits for the build and leaves nothing behind (I3)', async () => {
    const { backend, service } = await setup()
    backend.setCreateDelay(50)
    const creating = service.create('alice', { name: 'slow' }).catch((e: unknown) => e)
    await new Promise((r) => setTimeout(r, 10))
    const [s] = await service.list('alice')
    await service.destroy('alice', s!.id)
    await creating
    expect(await backend.listManaged()).toEqual([])
    await expect(service.get('alice', s!.id)).rejects.toBeInstanceOf(NotFoundError)
  })

  it('a failed create leaves nothing behind: no record and no backend leftovers (C1)', async () => {
    const { backend, service } = await setup()
    backend.failNextCreate('setup command "exit 3" failed')
    await expect(service.create('alice', { name: 'bad' })).rejects.toThrow('exit 3')
    expect(await service.list('alice')).toEqual([])
    expect(backend.calls.some((c) => /^destroy sbx_\w+ keep=false$/.test(c))).toBe(true)
    // It does not count against the owner's limits.
    await expect(service.create('alice', { name: 'good' })).resolves.toMatchObject({ state: 'running' })
  })

  it('stop, destroy and endpoint answer BackendUnavailableError when Docker is unreachable (I2)', async () => {
    const { backend, service } = await setup()
    const s = await service.create('alice', { name: 'box' })
    backend.failConnections('connect ECONNREFUSED /var/run/docker.sock')
    await expect(service.stop('alice', s.id)).rejects.toBeInstanceOf(BackendUnavailableError)
    await expect(service.endpoint('alice', s.id)).rejects.toBeInstanceOf(BackendUnavailableError)
    await expect(service.destroy('alice', s.id)).rejects.toBeInstanceOf(BackendUnavailableError)
    backend.failConnections(undefined)
    expect((await service.get('alice', s.id)).state).not.toBe('deleting')
  })

  it('the idle sweep skips a sandbox with an open connection and counts its close as use (I4)', async () => {
    const { service, advance } = await setup()
    const s = await service.create('alice', { name: 'busy' })
    const done = service.beginUse(s.id)
    advance(31 * 60_000)
    expect(await service.sweepIdle()).toEqual([])
    done()
    expect(await service.sweepIdle()).toEqual([])
    advance(31 * 60_000)
    expect(await service.sweepIdle()).toEqual([s.id])
  })

  it('the sweep re-applies guard rules to running sandboxes (I8)', async () => {
    const { backend, service } = await setup()
    const s = await service.create('alice', { name: 'box' })
    backend.calls.length = 0
    await service.sweepIdle()
    expect(backend.calls).toContain(`maintain ${s.id}`)
  })

  it("an owner's last sandbox removed releases the owner's network (I6)", async () => {
    const { backend, service } = await setup()
    const a = await service.create('alice', { name: 'a' })
    const b = await service.create('alice', { name: 'b' })
    await service.destroy('alice', a.id)
    expect(backend.calls).not.toContain('releaseOwner alice')
    await service.destroy('alice', b.id)
    expect(backend.calls).toContain('releaseOwner alice')
  })
})

describe('limits', () => {
  const limited = (over: Partial<typeof config.limits>, owners: typeof config.limits.owners = {}) => {
    return setupWith({ ...config, limits: { ...config.limits, ...over, owners } })
  }

  it('caps sandboxes per owner, per owner running, and lets per-owner overrides raise it', async () => {
    const { service } = await limited({ maxPerOwner: 2, maxRunningPerOwner: 1 }, { bob: { maxPerOwner: 3, maxRunningPerOwner: 3 } })
    const a = await service.create('alice', { name: 'a' })
    await expect(service.create('alice', { name: 'b' })).rejects.toMatchObject({ name: 'QuotaExceededError', message: expect.stringContaining('running') })
    await service.stop('alice', a.id)
    const b = await service.create('alice', { name: 'b' })
    await expect(service.create('alice', { name: 'c' })).rejects.toMatchObject({ name: 'QuotaExceededError', message: expect.stringContaining('limit 2') })
    await expect(service.start('alice', a.id)).rejects.toMatchObject({ name: 'QuotaExceededError' })
    await service.stop('alice', b.id)
    expect((await service.start('alice', a.id)).state).toBe('running')
    for (const n of ['1', '2', '3']) await service.create('bob', { name: n })
  })

  it('caps the whole service, running and total', async () => {
    const { service } = await limited({ maxTotal: 2, maxRunningTotal: 1 })
    const a = await service.create('alice', { name: 'a' })
    await expect(service.create('bob', { name: 'b' })).rejects.toMatchObject({ name: 'QuotaExceededError' })
    await service.stop('alice', a.id)
    await service.create('bob', { name: 'b' })
    await expect(service.create('carol', { name: 'c' })).rejects.toMatchObject({ name: 'QuotaExceededError', message: expect.stringContaining('service') })
  })

  it('rate-limits creates and resets per owner per hour', async () => {
    const { service, advance } = await limited({ maxCreatesPerHour: 2, maxPerOwner: 10, maxRunningPerOwner: 10 })
    const a = await service.create('alice', { name: 'a' })
    await service.reset('alice', a.id, { keepWorkspace: true })
    await expect(service.create('alice', { name: 'b' })).rejects.toMatchObject({ name: 'QuotaExceededError', message: expect.stringContaining('per hour') })
    advance(61 * 60_000)
    await service.create('alice', { name: 'b' })
  })

  it('refuses templates asking for more than the per-sandbox maximum', async () => {
    const { service } = await limited({ maxCpus: 2, maxMemoryMb: 1024 })
    await expect(service.create('alice', { name: 'a', template: { resources: { cpus: 4 } } })).rejects.toMatchObject({ name: 'LimitError' })
    await expect(service.create('alice', { name: 'a', template: { resources: { memoryMb: 4096 } } })).rejects.toMatchObject({ name: 'LimitError' })
  })
})

describe('places', () => {
  const rec = (over: Partial<import('../src/store/types.ts').PlaceRecord> = {}) => ({ id: 'remote', name: 'Remote', kind: 'fake', config: {}, secrets: null, enabled: true, isDefault: false, maxRunning: null, gpus: null, createdAt: 1, updatedAt: 1, ...over })
  async function two(limits?: Partial<typeof config.limits>) {
    const store = createMemoryStore()
    const local = createFakeDriver()
    const remote = createFakeDriver()
    await store.places.insert(rec())
    const cfg = limits ? { ...config, limits: { ...config.limits, ...limits } } : config
    const places = await createPlaceRegistry({ store, config: cfg, local, drivers: { fake: () => remote } })
    const service = createSandboxService({ store, places, config: cfg, provision: noBootstrap })
    return { store, local, remote, places, service }
  }

  it('create uses input.place, then template.place, then the default', async () => {
    const { store, places, service } = await two({ maxRunningPerOwner: 50 })
    expect((await service.create('alice', { name: 'a' })).backend).toBe('local')
    expect((await service.create('alice', { name: 'b', template: { place: 'remote' } })).backend).toBe('remote')
    expect((await service.create('alice', { name: 'c', template: { place: 'remote' }, place: 'local' })).backend).toBe('local')
    await store.places.update('remote', { isDefault: true })
    await places.reload()
    expect((await service.create('alice', { name: 'd' })).backend).toBe('remote')
    await expect(service.create('alice', { name: 'e', place: 'nope' })).rejects.toMatchObject({ name: 'LimitError', message: "no place 'nope'" })
    await expect(service.create('alice', { name: 'f', place: 'remote', gpus: 1 })).rejects.toMatchObject({ name: 'LimitError', message: "place 'Remote' has no GPUs" })
  })

  it('a disabled place refuses create and start (place_disabled) but allows stop and delete', async () => {
    const { store, places, service } = await two()
    const s = await service.create('alice', { name: 'a', place: 'remote' })
    const t = await service.create('alice', { name: 't', place: 'remote' })
    await service.stop('alice', t.id)
    await store.places.update('remote', { enabled: false })
    await places.reload()
    await expect(service.create('alice', { name: 'b', place: 'remote' })).rejects.toBeInstanceOf(PlaceDisabledError)
    await expect(service.start('alice', t.id)).rejects.toBeInstanceOf(PlaceDisabledError)
    expect((await service.stop('alice', s.id)).state).toBe('stopped')
    await service.destroy('alice', s.id)
    await expect(service.get('alice', s.id)).rejects.toBeInstanceOf(NotFoundError)
  })

  it('reconcile skips an unavailable place', async () => {
    const { local, remote, service } = await two()
    const l = await service.create('alice', { name: 'l', place: 'local' })
    const r = await service.create('alice', { name: 'r', place: 'remote' })
    local.forget(l.id)
    remote.forget(r.id)
    remote.setAvailable(false, 'down')
    const out = await service.reconcile()
    expect(out.missing).toEqual([l.id])
    expect((await service.get('alice', r.id)).state).toBe('running')
    expect((await service.get('alice', l.id)).state).toBe('failed')
  })

  it('calls to an unavailable place fail with place_unavailable naming it', async () => {
    const { remote, service } = await two()
    const r = await service.create('alice', { name: 'r', place: 'remote' })
    remote.setAvailable(false, 'down')
    await expect(service.create('alice', { name: 'x', place: 'remote' })).rejects.toMatchObject({ name: 'PlaceUnavailableError', message: expect.stringContaining("'Remote'") })
    remote.failConnections('connect ECONNREFUSED')
    const e = await service.stop('alice', r.id).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(PlaceUnavailableError)
    expect((e as Error).message).toContain("'Remote'")
  })

  it('maxRunning per place is enforced', async () => {
    const { store, places, service } = await two()
    await store.places.update('remote', { maxRunning: 1 })
    await places.reload()
    const a = await service.create('alice', { name: 'a', place: 'remote' })
    await expect(service.create('bob', { name: 'b', place: 'remote' })).rejects.toMatchObject({ name: 'QuotaExceededError', message: expect.stringContaining("'Remote'") })
    await service.create('bob', { name: 'c', place: 'local' })
    await service.stop('alice', a.id)
    expect((await service.create('bob', { name: 'd', place: 'remote' })).state).toBe('running')
  })

  it('pre-upgrade sandbox still starts', async () => {
    const store = createMemoryStore()
    const places = await createPlaceRegistry({ store, config, local: createFakeDriver(), drivers: {} })
    const service = createSandboxService({ store, places, config, provision: noBootstrap })
    await store.sandboxes.insert({ id: `sbx_${'1'.repeat(32)}`, owner: 'alice', name: 'old', backend: 'local', template: {}, templateId: null, state: 'stopped', handle: {}, handleSecrets: null, error: null, progress: null, createdAt: 1, startedAt: null, lastUsedAt: null })
    expect((await service.start('alice', `sbx_${'1'.repeat(32)}`)).state).toBe('running')
  })

  it('endpoint passes the driver token when it gives one', async () => {
    const { remote, service } = await two()
    const r = await service.create('alice', { name: 'r', place: 'remote' })
    const release = () => {}
    remote.envdEndpoint = async () => ({ baseUrl: 'http://127.0.0.1:9', token: 'driver-token', release })
    expect(await service.endpoint('alice', r.id)).toEqual({ baseUrl: 'http://127.0.0.1:9', token: 'driver-token', release })
  })
})

describe('exclusive GPUs', () => {
  const gpus = [{ index: 0, uuid: 'GPU-0', name: 'A100' }, { index: 1, uuid: 'GPU-1', name: 'A100' }]

  it('concurrent starts never share a GPU', async () => {
    const { backend, service } = await setup()
    backend.setGpus(gpus)
    const results = await Promise.allSettled([1, 2, 3].map((n) => service.create('alice', { name: `g${String(n)}`, gpus: 1 })))
    const ok = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof service.create>>> => r.status === 'fulfilled')
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    expect(ok.length).toBe(2)
    expect(failed.length).toBe(1)
    expect(failed[0]!.reason).toMatchObject({ name: 'GpuUnavailableError', message: "place 'Local Docker' has 0 of 2 GPUs free" })
    expect(new Set(ok.map((r) => r.value.handle.gpuIds)).size).toBe(2)
    expect(ok.map((r) => r.value.handle.gpuIds).sort()).toEqual(['GPU-0', 'GPU-1'])
    expect([...backend.gpuIds.values()].flat().sort()).toEqual(['GPU-0', 'GPU-1'])
  })

  it('stopping frees the GPU for the next start', async () => {
    const { backend, service } = await setup()
    backend.setGpus([gpus[0]!])
    const a = await service.create('alice', { name: 'a', gpus: 1 })
    const b = await service.create('alice', { name: 'b', template: {} })
    await service.stop('alice', b.id)
    await expect(service.create('alice', { name: 'c', gpus: 1 })).rejects.toMatchObject({ name: 'GpuUnavailableError' })
    const stopped = await service.stop('alice', a.id)
    expect(stopped.handle.gpuIds).toBeUndefined()
    const c = await service.create('alice', { name: 'c', gpus: 1 })
    expect(c.handle.gpuIds).toBe('GPU-0')
    // a start of the stopped one while c holds the only GPU is refused and leaves it stopped.
    await expect(service.start('alice', a.id)).rejects.toMatchObject({ name: 'GpuUnavailableError' })
    expect((await service.get('alice', a.id)).state).toBe('stopped')
    await service.stop('alice', c.id)
    expect((await service.start('alice', a.id)).handle.gpuIds).toBe('GPU-0')
    expect(backend.gpuIds.get(a.id)).toEqual(['GPU-0'])
  })

  it('a failed start releases its GPUs', async () => {
    const { backend, service } = await setup()
    backend.setGpus([gpus[0]!])
    const a = await service.create('alice', { name: 'a', gpus: 1 })
    await service.stop('alice', a.id)
    backend.failNextStart('boom')
    await expect(service.start('alice', a.id)).rejects.toThrow('boom')
    expect((await service.get('alice', a.id)).handle.gpuIds).toBeUndefined()
    expect((await service.create('alice', { name: 'b', gpus: 1 })).handle.gpuIds).toBe('GPU-0')
  })

  it('a create asking for GPUs on a place without GPUs is invalid_request', async () => {
    const { backend, service } = await setup()
    backend.setGpus([])
    await expect(service.create('alice', { name: 'x', gpus: 1 })).rejects.toMatchObject({ name: 'LimitError', message: "place 'Local Docker' has no GPUs" })
  })
})

describe('create progress', () => {
  it('is stored while provisioning, in order, and removed when the sandbox is running', async () => {
    const store = createMemoryStore()
    const backend = createFakeDriver()
    const places = await createPlaceRegistry({ store, config, local: backend, drivers: {} })
    const seen: unknown[] = []
    let id = ''
    const provision = async (_d: unknown, sid: string, h: Record<string, string>, _s: unknown, progress?: (p: { stage: string; step?: number; steps?: number; detail?: string }) => void) => {
      id = sid
      const snap = async () => seen.push((await store.sandboxes.getAny(sid))?.progress?.stage)
      progress?.({ stage: 'installing_packages' })
      await new Promise((r) => setTimeout(r, 10))
      await snap()
      progress?.({ stage: 'running_setup', step: 1, steps: 2, detail: 'npm install' })
      await new Promise((r) => setTimeout(r, 10))
      const mid = (await store.sandboxes.getAny(sid))?.progress
      expect(mid).toMatchObject({ stage: 'running_setup', step: 1, steps: 2, detail: 'npm install' })
      return h
    }
    const service = createSandboxService({ store, places, config, provision: provision as never })
    const s = await service.create('alice', { name: 'box' })
    expect(seen).toEqual(['installing_packages'])
    expect(s.state).toBe('running')
    expect((await store.sandboxes.getAny(id))?.progress).toBeNull()
  })

  it('starts at "starting" and is cleared when the create fails', async () => {
    const store = createMemoryStore()
    const backend = createFakeDriver()
    const places = await createPlaceRegistry({ store, config, local: backend, drivers: {} })
    const stages: string[] = []
    const provision = async (_d: unknown, _id: string, _h: unknown, _s: unknown, progress?: (p: { stage: string }) => void) => {
      progress?.({ stage: 'preparing' })
      throw new Error('apt failed')
    }
    const service = createSandboxService({ store, places, config, provision: provision as never })
    const orig = store.sandboxes.update
    store.sandboxes.update = async (id, owner, patch) => {
      if (patch.progress) stages.push(patch.progress.stage)
      return orig(id, owner, patch)
    }
    await expect(service.create('alice', { name: 'box' })).rejects.toThrow('apt failed')
    expect(stages).toEqual(['starting', 'preparing'])
    expect((await store.sandboxes.listAll()).length).toBe(0)
  })
})

describe('deleting stopped sandboxes', () => {
  const DAY = 86_400_000
  const after10Days = { ...config, deleteStoppedDays: 10 }

  it('is off unless asked for', async () => {
    const { service, advance } = await setup()
    const s = await service.create('alice', { name: 'old' })
    await service.stop('alice', s.id)
    advance(1000 * DAY)
    expect(await service.sweepStopped()).toEqual([])
    expect((await service.get('alice', s.id)).state).toBe('stopped')
  })

  it('deletes only what is stopped and known to be unused for that long, and keeps snapshots', async () => {
    const { store, backend, service, advance } = await setupWith(after10Days)
    const make = async (name: string, stopped = true) => {
      const s = await service.create(name, { name })
      if (stopped) await service.stop(name, s.id)
      return s.id
    }
    const old = await make('old')
    const running = await make('running', false)
    const kept = await make('kept')
    await store.sandboxes.update(kept, 'kept', { keepRunning: true })
    const open = await make('open')
    service.beginUse(open)
    const unknown = await make('unknown')
    await store.sandboxes.update(unknown, 'unknown', { lastUsedAt: null })
    const making = await make('making')
    await store.sandboxes.update(making, 'making', { state: 'provisioning' })
    const failed = await make('failed')
    await store.sandboxes.update(failed, 'failed', { state: 'failed' })
    await store.snapshots.insert({ id: 'snp_1', owner: 'old', sandboxId: old, place: 'service', level: 'workspace', name: 'n', state: 'ready', handle: {}, handleSecrets: null, sizeBytes: 1, error: null, createdAt: 1, expiresAt: null })
    advance(11 * DAY)
    const recent = await make('recent')
    backend.calls.length = 0

    expect((await service.sweepStopped()).map((s) => s.id)).toEqual([old])

    expect(backend.calls.filter((c) => c.startsWith('destroy'))).toEqual([`destroy ${old} keep=false`])
    expect((await store.sandboxes.listAll()).map((r) => r.id).sort()).toEqual([running, kept, open, unknown, making, failed, recent].sort())
    expect(await store.snapshots.get('snp_1', 'old')).toBeDefined()
  })

  it('counts from when a person stopped it, or from the last sign of an open connection', async () => {
    const { service, advance } = await setupWith(after10Days)
    const stopped = await service.create('alice', { name: 'stopped by hand' })
    const open = await service.create('bob', { name: 'connected' })
    const end = service.beginUse(open.id)
    advance(30 * DAY)
    await service.stop('alice', stopped.id)
    await service.sweepIdle()
    expect((await service.get('bob', open.id)).lastUsedAt).toBe((await service.get('alice', stopped.id)).lastUsedAt)
    expect(await service.sweepStopped()).toEqual([])
    end()
  })
})
