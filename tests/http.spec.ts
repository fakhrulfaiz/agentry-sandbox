import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createFakeDriver } from '../src/places/drivers/fake.ts'
import { startServer, type TestServer } from './support/server.ts'
import { startTestService } from '../src/testing.ts'

let s: TestServer
beforeEach(async () => {
  s = await startServer()
})
afterEach(async () => s.close())

const json = async (r: Response) => (await r.json()) as Record<string, unknown>

describe('HTTP API', () => {
  it('health needs no key', async () => {
    const r = await fetch(`${s.url}/v1/health`)
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ ok: true })
  })

  it('rejects a missing or wrong key with 401', async () => {
    for (const key of [null, 'wrong']) {
      const r = await s.call('/v1/sandboxes', { key })
      expect(r.status).toBe(401)
      expect(await json(r)).toEqual({ error: { code: 'unauthorized', message: expect.any(String) } })
    }
  })

  it('requires X-Agentry-Owner', async () => {
    const r = await s.call('/v1/sandboxes', { owner: null })
    expect(r.status).toBe(400)
    expect((await json(r)).error).toMatchObject({ code: 'owner_required' })
  })

  it('shows progress on a provisioning sandbox (get and list) and nowhere else', async () => {
    const id = `sbx_${'7'.repeat(32)}`
    await s.store.sandboxes.insert({ id, owner: 'alice', name: 'box', backend: 'local', template: {}, templateId: null, state: 'provisioning', handle: {}, handleSecrets: null, error: null, progress: { stage: 'running_setup', step: 2, steps: 3, detail: 'npm install', updatedAt: 1_764_230_000_500 }, createdAt: 1, startedAt: null, lastUsedAt: null })
    const expected = { stage: 'running_setup', step: 2, steps: 3, detail: 'npm install', updated_at: 1_764_230_000 }
    expect((await json(await s.call(`/v1/sandboxes/${id}`))).progress).toEqual(expected)
    expect(((await json(await s.call('/v1/sandboxes'))).data as { progress?: unknown }[])[0]!.progress).toEqual(expected)
    await s.store.sandboxes.update(id, 'alice', { state: 'running', progress: null })
    expect(await json(await s.call(`/v1/sandboxes/${id}`))).not.toHaveProperty('progress')
    // Even a stale progress is never shown once the sandbox is not provisioning.
    await s.store.sandboxes.update(id, 'alice', { progress: { stage: 'finishing', updatedAt: 1 } })
    expect(await json(await s.call(`/v1/sandboxes/${id}`))).not.toHaveProperty('progress')
  })

  it('create, list, get, start, stop, reset, delete round-trip', async () => {
    const created = await s.call('/v1/sandboxes', { method: 'POST', body: JSON.stringify({ name: 'box', template: { image: 'python:3.13', setup_commands: ['echo hi'], resources: { memory_mb: 1024 } } }) })
    expect(created.status).toBe(201)
    const sbx = await json(created)
    expect(sbx).toMatchObject({ object: 'sandbox', name: 'box', state: 'running', backend: 'local', image: 'python:3.13', template: { image: 'python:3.13', setup_commands: ['echo hi'], resources: { memory_mb: 1024 } } })
    expect(typeof sbx.created_at).toBe('number')
    const id = sbx.id as string
    expect(((await json(await s.call('/v1/sandboxes'))).data as unknown[]).length).toBe(1)
    expect((await json(await s.call(`/v1/sandboxes/${id}`))).id).toBe(id)
    expect((await json(await s.call(`/v1/sandboxes/${id}/stop`, { method: 'POST' }))).state).toBe('stopped')
    expect((await json(await s.call(`/v1/sandboxes/${id}/start`, { method: 'POST' }))).state).toBe('running')
    expect((await json(await s.call(`/v1/sandboxes/${id}/reset`, { method: 'POST', body: JSON.stringify({ keep_workspace: false }) }))).state).toBe('running')
    expect(s.backend.calls).toContain(`destroy ${id} keep=false`)
    expect((await s.call(`/v1/sandboxes/${id}`, { method: 'DELETE' })).status).toBe(204)
    expect((await s.call(`/v1/sandboxes/${id}`)).status).toBe(404)
  })

  it('says what a sandbox runs in', async () => {
    s.backend.setRunsc(true)
    for (const [asked, runsIn] of [[undefined, 'container'], ['standard', 'container'], ['strong', 'gvisor']]) {
      const made = await json(await s.call('/v1/sandboxes', { method: 'POST', body: JSON.stringify({ name: 'b', template: asked ? { isolation: asked } : {} }) }))
      expect(made.runs_in).toBe(runsIn)
      await s.call(`/v1/sandboxes/${made.id as string}`, { method: 'DELETE' })
    }
  })

  it('templates CRUD, and sandboxes made from a template', async () => {
    const t = await json(await s.call('/v1/templates', { method: 'POST', body: JSON.stringify({ name: 'py', spec: { image: 'python:3.13', network: false, env: { A: '1' } } }) }))
    expect(t).toMatchObject({ object: 'template', name: 'py', spec: { image: 'python:3.13', network: false, env: { A: '1' } } })
    const u = await json(await s.call(`/v1/templates/${t.id as string}`, { method: 'PUT', body: JSON.stringify({ name: 'py2', spec: { image: 'python:3.12' } }) }))
    expect(u).toMatchObject({ name: 'py2', spec: { image: 'python:3.12' } })
    const sbx = await json(await s.call('/v1/sandboxes', { method: 'POST', body: JSON.stringify({ name: 'b', template_id: t.id }) }))
    expect(sbx).toMatchObject({ template_id: t.id, image: 'python:3.12' })
    expect(((await json(await s.call('/v1/templates'))).data as unknown[]).length).toBe(1)
    expect((await s.call(`/v1/templates/${t.id as string}`, { method: 'DELETE' })).status).toBe(204)
  })

  it('rejects invalid input with 400 invalid_request', async () => {
    for (const body of [{}, { name: '' }, { name: 'x', template: { packages: 'jq' } }, { name: 'x', template: { env: { 'BAD KEY': '1' } } }, { name: 'x', template: { resources: { cpus: 0 } } }]) {
      const r = await s.call('/v1/sandboxes', { method: 'POST', body: JSON.stringify(body) })
      expect(r.status).toBe(400)
      expect((await json(r)).error).toMatchObject({ code: 'invalid_request' })
    }
    expect((await s.call('/v1/sandboxes', { method: 'POST', body: '{not json' })).status).toBe(400)
  })

  it("another owner's sandbox, template and relay path are 404", async () => {
    const sbx = await json(await s.call('/v1/sandboxes', { method: 'POST', body: JSON.stringify({ name: 'box' }) }))
    const t = await json(await s.call('/v1/templates', { method: 'POST', body: JSON.stringify({ name: 'py', spec: {} }) }))
    for (const [path, method] of [[`/v1/sandboxes/${sbx.id as string}`, 'GET'], [`/v1/sandboxes/${sbx.id as string}/stop`, 'POST'], [`/v1/sandboxes/${sbx.id as string}`, 'DELETE'], [`/v1/templates/${t.id as string}`, 'GET'], [`/v1/sandboxes/${sbx.id as string}/envd/health`, 'GET']] as const) {
      const r = await s.call(path, { method, owner: 'bob' })
      expect(r.status, `${method} ${path}`).toBe(404)
      expect((await json(r)).error).toMatchObject({ code: 'not_found' })
    }
  })

  it('backend down answers 503 place_unavailable, and /backends says why', async () => {
    s.backend.setAvailable(false, 'Docker is not reachable')
    const r = await s.call('/v1/sandboxes', { method: 'POST', body: JSON.stringify({ name: 'box' }) })
    expect(r.status).toBe(503)
    expect((await json(r)).error).toMatchObject({ code: 'place_unavailable', message: expect.stringContaining('Docker is not reachable') })
    expect((await json(await s.call('/v1/backends'))).data).toEqual([{ id: 'local', name: 'Local Docker', default: true, kind: 'fake', available: false, reason: 'Docker is not reachable', capabilities: expect.any(Object), snapshots: [], default_image: { name: 'ghcr.io/fakhrulfaiz/agentry-sandbox:1' } }])
  })

  it('GET /v1/backends lists places default-first with gpus', async () => {
    await s.close()
    s = await startServer({ 'fake-ssh': () => Object.assign(createFakeDriver(), { kind: 'fake-ssh' }) })
    s.backend.setGpus([{ index: 0, uuid: 'GPU-0', name: 'A100' }, { index: 1, uuid: 'GPU-1', name: 'A100' }])
    const t = Date.now()
    await s.store.places.insert({ id: 'gpu1', name: 'Alpha GPU box', kind: 'fake-ssh', config: {}, secrets: null, enabled: true, isDefault: false, maxRunning: null, gpus: null, createdAt: t, updatedAt: t })
    await s.store.places.insert({ id: 'off', name: 'Disabled', kind: 'fake-ssh', config: {}, secrets: null, enabled: false, isDefault: false, maxRunning: null, gpus: null, createdAt: t, updatedAt: t })
    await s.places.reload()
    const data = (await json(await s.call('/v1/backends'))).data as { id: string; name: string; default: boolean; gpus?: unknown }[]
    expect(data.map((p) => [p.id, p.default])).toEqual([['local', true], ['gpu1', false]])
    expect(data[0]!.gpus).toEqual({ count: 2, models: ['A100'] })
    expect(data[0]).toMatchObject({ capabilities: { gpu: false, persistent: true } })
    expect(data[1]!.gpus).toBeUndefined()
  })

  it('create with an unknown place answers 400 naming it', async () => {
    const r = await s.call('/v1/sandboxes', { method: 'POST', body: JSON.stringify({ name: 'box', place: 'nowhere' }) })
    expect(r.status).toBe(400)
    expect((await json(r)).error).toMatchObject({ code: 'invalid_request', message: expect.stringContaining('nowhere') })
    const ok = await json(await s.call('/v1/sandboxes', { method: 'POST', body: JSON.stringify({ name: 'box', place: 'local' }) }))
    expect(ok).toMatchObject({ place: 'local', backend: 'local', gpus: 0 })
  })

  it('unknown routes answer 404', async () => {
    expect((await s.call('/v1/nope')).status).toBe(404)
  })
})

describe('limits over HTTP', () => {
  it('says whether Agentry chats can run in a new sandbox', async () => {
    expect(await json(await s.call('/v1/limits'))).toMatchObject({ object: 'limits', chat_helper: 'ready' })
    const off = await startTestService({ AGENTRY_SANDBOX_DSH_RUNTIME_IMAGE: 'none' })
    try {
      expect(await json(await fetch(`${off.url}/v1/limits`, { headers: { authorization: `Bearer ${off.key}`, 'x-agentry-owner': 'a' } }))).toMatchObject({ chat_helper: 'missing' })
    } finally {
      await off.close()
    }
  })

  it('answers 429 quota_exceeded with the reason, and 400 for an oversized template', async () => {
    s.service.setLimitsForTest?.({ maxPerOwner: 1 })
    expect((await s.call('/v1/sandboxes', { method: 'POST', body: JSON.stringify({ name: 'a' }) })).status).toBe(201)
    const r = await s.call('/v1/sandboxes', { method: 'POST', body: JSON.stringify({ name: 'b' }) })
    expect(r.status).toBe(429)
    expect((await json(r)).error).toMatchObject({ code: 'quota_exceeded', message: expect.stringContaining('limit 1') })
    const big = await s.call('/v1/sandboxes', { method: 'POST', body: JSON.stringify({ name: 'c', template: { resources: { cpus: 64 } } }) })
    expect(big.status).toBe(400)
  })
})

describe('image info', () => {
  it('reads org.agentry labels, and nothing from an unlabelled image', async () => {
    const { imageInfoFromLabels } = await import('../src/places/drivers/docker.ts')
    expect(imageInfoFromLabels({ 'org.agentry.runtimes': '{"node":"24.21.0","python":"3.11","bad":1}', 'org.agentry.python-packages': 'pandas  numpy', 'org.agentry.tools': 'git' }))
      .toEqual({ runtimes: { node: '24.21.0', python: '3.11' }, python_packages: ['pandas', 'numpy'], tools: ['git'] })
    expect(imageInfoFromLabels({ 'org.agentry.runtimes': 'not json' })).toBeUndefined()
    expect(imageInfoFromLabels({})).toBeUndefined()
  })
})
