import { createHash } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { startTestService, type TestService } from '../src/testing.ts'

const adminKey = 'admin-key-for-own-keys-0123456789'
let svc: TestService | undefined
afterEach(async () => { await svc?.close(); svc = undefined })

const as = (key: string, owner?: string) => async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${svc!.url}${path}`, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(owner ? { 'x-agentry-owner': owner } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: res.status, body: (await res.json()) as any }
}

it('a service key makes keys for the user it names, and nobody else sees or revokes them', async () => {
  svc = await startTestService({ AGENTRY_SANDBOX_ADMIN_KEYS: `sha256:${createHash('sha256').update(adminKey).digest('hex')}`, AGENTRY_SANDBOX_PUBLIC_URL: 'https://box.example.ts.net' })
  const alice = as(svc.key, 'alice')
  const bob = as(svc.key, 'bob')
  expect((await alice('GET', '/v1/me')).body).toMatchObject({ kind: 'service', owner: null })
  const made = await alice('POST', '/v1/keys', { name: 'Laptop' })
  expect(made).toMatchObject({ status: 201, body: { owner: 'alice', address: 'https://box.example.ts.net' } })

  const laptop = as(made.body.key, 'bob')
  expect((await laptop('GET', '/v1/me')).body).toMatchObject({ kind: 'access', owner: 'alice' })
  expect((await laptop('POST', '/v1/keys', { name: 'More' })).status).toBe(403)
  expect((await laptop('GET', '/v1/keys')).status).toBe(403)

  expect((await bob('GET', '/v1/keys')).body.data).toEqual([])
  expect((await bob('DELETE', `/v1/keys/${made.body.id}`)).status).toBe(404)
  expect(JSON.stringify((await alice('GET', '/v1/keys')).body)).not.toContain(made.body.key)
  expect((await as(adminKey)('GET', '/v1/admin/keys')).body.data).toHaveLength(1)
  expect((await alice('DELETE', `/v1/keys/${made.body.id}`)).status).toBe(200)
  expect((await laptop('GET', '/v1/me')).status).toBe(401)
})
