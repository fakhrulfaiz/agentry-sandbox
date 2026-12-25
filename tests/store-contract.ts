/** The store contract, run against every Store implementation. */
import { beforeEach, describe, expect, it } from 'vitest'
import type { PlaceRecord, SandboxRecord, SnapshotRecord, Store, TemplateRecord } from '../src/store/types.ts'

let n = 0
export const sandbox = (over: Partial<SandboxRecord> = {}): SandboxRecord => ({
  id: `sbx_${(++n).toString(16).padStart(32, '0')}`,
  owner: 'alice',
  name: 'box',
  backend: 'docker',
  template: { image: 'debian:bookworm-slim', packages: ['jq'], env: { A: '1' } },
  templateId: null,
  state: 'provisioning',
  handle: {},
  handleSecrets: null,
  error: null,
  progress: null,
  createdAt: 1_000 + n,
  startedAt: null,
  lastUsedAt: null,
  ...over,
})
const template = (over: Partial<TemplateRecord> = {}): TemplateRecord => ({
  id: `tpl_${(++n).toString(16).padStart(32, '0')}`,
  owner: 'alice',
  name: 'python',
  spec: { image: 'python:3.13', setupCommands: ['pip install rich'], files: [{ path: 'a.txt', content: 'x' }], network: false },
  createdAt: 5,
  updatedAt: 5,
  ...over,
})

export const snapshot = (over: Partial<SnapshotRecord> = {}): SnapshotRecord => ({
  id: `snap_${(++n).toString(16).padStart(32, '0')}`,
  owner: 'alice',
  sandboxId: 'sbx_1',
  place: 'service',
  level: 'workspace',
  name: 'before refactor',
  state: 'saving',
  handle: { file: 'snap_x.tar.gz' },
  handleSecrets: null,
  sizeBytes: null,
  error: null,
  createdAt: 1_000 + n,
  expiresAt: null,
  ...over,
})

const place = (over: Partial<PlaceRecord> = {}): PlaceRecord => ({
  id: `plc_${(++n).toString(16).padStart(32, '0')}`,
  name: 'lab',
  kind: 'ssh',
  config: { host: 'h', port: 22, nested: { a: [1, 2] } },
  secrets: 'c2VhbGVk',
  enabled: true,
  isDefault: false,
  maxRunning: 4,
  gpus: [{ index: 0, uuid: 'GPU-1', name: 'A100' }],
  createdAt: 7,
  updatedAt: 7,
  ...over,
})

export function storeContract(name: string, make: () => Promise<Store>) {
  describe(name, () => {
    let store: Store
    beforeEach(async () => {
      store = await make()
    })

    it('remembers which sandboxes are kept running', async () => {
    const r = sandbox()
    await store.sandboxes.insert(r)
    expect((await store.sandboxes.get(r.id, r.owner))!.keepRunning ?? false).toBe(false)
    expect((await store.sandboxes.update(r.id, r.owner, { keepRunning: true }))!.keepRunning).toBe(true)
    expect((await store.sandboxes.get(r.id, r.owner))!.keepRunning).toBe(true)
  })

  it('get by another owner returns undefined', async () => {
      const r = sandbox()
      await store.sandboxes.insert(r)
      expect(await store.sandboxes.get(r.id, 'alice')).toEqual(r)
      expect(await store.sandboxes.get(r.id, 'bob')).toBeUndefined()
      expect(await store.sandboxes.getAny(r.id)).toEqual(r)
    })

    it('update patches state, handle and error and returns the row', async () => {
      const r = sandbox()
      await store.sandboxes.insert(r)
      const u = await store.sandboxes.update(r.id, 'alice', { state: 'running', handle: { containerId: 'c1' }, error: null, startedAt: 9 })
      expect(u).toMatchObject({ state: 'running', handle: { containerId: 'c1' }, startedAt: 9 })
      expect(await store.sandboxes.update(r.id, 'bob', { state: 'failed' })).toBeUndefined()
      expect((await store.sandboxes.get(r.id, 'alice'))?.state).toBe('running')
    })

    it('list is owner-scoped and ordered by createdAt', async () => {
      const a = sandbox({ createdAt: 20 })
      const b = sandbox({ createdAt: 10 })
      const c = sandbox({ owner: 'bob' })
      for (const r of [a, b, c]) await store.sandboxes.insert(r)
      expect((await store.sandboxes.list('alice')).map((r) => r.id)).toEqual([b.id, a.id])
    })

    it('settings round-trip as JSON and can be removed', async () => {
      expect(await store.settings.get('limits')).toBeUndefined()
      await store.settings.set('limits', { maxPerOwner: 9, owners: { bob: { maxPerOwner: 2 } } })
      expect(await store.settings.get('limits')).toEqual({ maxPerOwner: 9, owners: { bob: { maxPerOwner: 2 } } })
      await store.settings.set('limits', { maxTotal: 3 })
      expect(await store.settings.get('limits')).toEqual({ maxTotal: 3 })
      await store.settings.set('limits', undefined)
      expect(await store.settings.get('limits')).toBeUndefined()
    })

    it('listAll returns every owner', async () => {
      const a = sandbox()
      const b = sandbox({ owner: 'bob' })
      await store.sandboxes.insert(a)
      await store.sandboxes.insert(b)
      const ids = (await store.sandboxes.listAll()).map((r) => r.id)
      expect(ids).toEqual(expect.arrayContaining([a.id, b.id]))
    })

    it('removal is owner-scoped', async () => {
      const r = sandbox()
      await store.sandboxes.insert(r)
      expect(await store.sandboxes.delete(r.id, 'bob')).toBe(false)
      expect(await store.sandboxes.delete(r.id, 'alice')).toBe(true)
      expect(await store.sandboxes.get(r.id, 'alice')).toBeUndefined()
    })

    it('template CRUD round-trips spec JSON exactly', async () => {
      const t = template()
      await store.templates.insert(t)
      expect(await store.templates.get(t.id, 'alice')).toEqual(t)
      expect(await store.templates.get(t.id, 'bob')).toBeUndefined()
      expect((await store.templates.list('alice')).map((x) => x.id)).toContain(t.id)
      const u = await store.templates.update(t.id, 'alice', { name: 'py', spec: { image: 'python:3.12' }, updatedAt: 6 })
      expect(u).toMatchObject({ name: 'py', spec: { image: 'python:3.12' }, updatedAt: 6 })
      expect(await store.templates.delete(t.id, 'alice')).toBe(true)
      expect(await store.templates.get(t.id, 'alice')).toBeUndefined()
    })

    it('places CRUD round-trips config and sealed secrets', async () => {
      const p = place()
      await store.places.insert(p)
      expect(await store.places.get(p.id)).toEqual(p)
      expect((await store.places.list()).map((x) => x.id)).toContain(p.id)
      const u = await store.places.update(p.id, { name: 'lab2', config: { host: 'z' }, secrets: null, gpus: null, maxRunning: null, enabled: false, updatedAt: 8 })
      expect(u).toEqual({ ...p, name: 'lab2', config: { host: 'z' }, secrets: null, gpus: null, maxRunning: null, enabled: false, updatedAt: 8 })
      expect(await store.places.update('plc_missing', { name: 'x' })).toBeUndefined()
      expect(await store.places.delete(p.id)).toBe(true)
      expect(await store.places.delete(p.id)).toBe(false)
      expect(await store.places.get(p.id)).toBeUndefined()
    })

    it('only one place isDefault after update sets another default', async () => {
      const a = place({ isDefault: true })
      const b = place()
      await store.places.insert(a)
      await store.places.insert(b)
      await store.places.update(b.id, { isDefault: true })
      expect((await store.places.get(a.id))?.isDefault).toBe(false)
      expect((await store.places.get(b.id))?.isDefault).toBe(true)
      expect((await store.places.list()).filter((x) => x.isDefault)).toHaveLength(1)
    })

    it('sandbox progress round-trips and clears', async () => {
      const r = sandbox()
      await store.sandboxes.insert(r)
      const p = { stage: 'running_setup' as const, step: 2, steps: 3, detail: 'npm install', updatedAt: 5 }
      expect((await store.sandboxes.update(r.id, 'alice', { progress: p }))?.progress).toEqual(p)
      expect((await store.sandboxes.get(r.id, 'alice'))?.progress).toEqual(p)
      expect((await store.sandboxes.update(r.id, 'alice', { progress: null }))?.progress).toBeNull()
    })

    it('sandbox handleSecrets round-trips', async () => {
      const r = sandbox({ handleSecrets: 'c2VhbGVk' })
      await store.sandboxes.insert(r)
      expect((await store.sandboxes.get(r.id, 'alice'))?.handleSecrets).toBe('c2VhbGVk')
      const u = await store.sandboxes.update(r.id, 'alice', { handleSecrets: 'bmV3' })
      expect(u?.handleSecrets).toBe('bmV3')
      expect((await store.sandboxes.update(r.id, 'alice', { handleSecrets: null }))?.handleSecrets).toBeNull()
    })

    it('snapshots are owner-scoped, round-trip and list by sandbox', async () => {
      const a = snapshot({ sandboxId: 'sbx_a', handleSecrets: 'c2VhbGVk', sizeBytes: 12 })
      const b = snapshot({ sandboxId: 'sbx_b' })
      const c = snapshot({ owner: 'bob', sandboxId: 'sbx_a' })
      for (const r of [a, b, c]) await store.snapshots.insert(r)
      expect(await store.snapshots.get(a.id, 'alice')).toEqual(a)
      expect(await store.snapshots.get(a.id, 'bob')).toBeUndefined()
      expect(await store.snapshots.getAny(a.id)).toEqual(a)
      expect((await store.snapshots.list('alice')).map((r) => r.id)).toEqual([a.id, b.id])
      expect((await store.snapshots.list('alice', { sandboxId: 'sbx_b' })).map((r) => r.id)).toEqual([b.id])
      expect((await store.snapshots.list('bob')).map((r) => r.id)).toEqual([c.id])
      expect((await store.snapshots.listAll()).map((r) => r.id).sort()).toEqual([a.id, b.id, c.id].sort())
    })

    it('snapshot update patches state, size and error; delete is owner-checked', async () => {
      const a = snapshot()
      await store.snapshots.insert(a)
      const u = await store.snapshots.update(a.id, 'alice', { state: 'ready', sizeBytes: 5_000_000_000, handle: { file: 'f' }, expiresAt: 99 })
      expect(u).toMatchObject({ state: 'ready', sizeBytes: 5_000_000_000, handle: { file: 'f' }, expiresAt: 99 })
      expect(await store.snapshots.update(a.id, 'bob', { state: 'failed' })).toBeUndefined()
      expect((await store.snapshots.update(a.id, 'alice', { state: 'failed', error: 'boom', sizeBytes: null }))).toMatchObject({ state: 'failed', error: 'boom', sizeBytes: null })
      expect(await store.snapshots.delete(a.id, 'bob')).toBe(false)
      expect(await store.snapshots.delete(a.id, 'alice')).toBe(true)
      expect(await store.snapshots.get(a.id, 'alice')).toBeUndefined()
    })

    it('activity is listed newest first per owner, page by page, and pruned by age and number', async () => {
      const add = (id: string, owner: string, at: number, by = 'key') => store.activity.add({ id, owner, at, by, via: 'mcp', did: 'Ran git', on: 'sbx_1', problem: 'no' })
      for (const [id, at] of [['act_1', 100], ['act_2', 200], ['act_3', 300]] as const) await add(id, 'alice', at)
      await add('act_4', 'bob', 400)
      const ids = async (opts: { limit: number; before?: string }) => (await store.activity.list('alice', opts)).map((e) => e.id)
      expect(await ids({ limit: 2 })).toEqual(['act_3', 'act_2'])
      expect(await ids({ limit: 2, before: 'act_2' })).toEqual(['act_1'])
      expect((await store.activity.list('bob', { limit: 9 }))[0]).toEqual({ id: 'act_4', owner: 'bob', at: 400, by: 'key', via: 'mcp', did: 'Ran git', on: 'sbx_1', problem: 'no' })
      // What another key did is not pushed out.
      await add('act_0', 'alice', 160, 'quiet key')
      await store.activity.prune(150, 1)
      expect(await ids({ limit: 9 })).toEqual(['act_3', 'act_0'])
      expect(await store.activity.list('bob', { limit: 9 })).toHaveLength(1)
    })

    it('listExpired returns snapshots past their expiry, any owner', async () => {
      const old = snapshot({ expiresAt: 100 })
      const oldBob = snapshot({ owner: 'bob', expiresAt: 150 })
      const fresh = snapshot({ expiresAt: 500 })
      const forever = snapshot({ expiresAt: null })
      for (const r of [old, oldBob, fresh, forever]) await store.snapshots.insert(r)
      expect((await store.snapshots.listExpired(200)).map((r) => r.id).sort()).toEqual([old.id, oldBob.id].sort())
    })
  })
}
