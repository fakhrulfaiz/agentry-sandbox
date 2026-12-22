import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createSqliteStore } from '../src/store/sqlite.ts'
import { sandbox, storeContract } from './store-contract.ts'

storeContract('sqlite store', async () => createSqliteStore(':memory:'))

it('keeps its records in one private file across a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentry-sqlite-'))
  try {
    const file = join(dir, 'data', 'sandbox.db')
    const first = createSqliteStore(file)
    const r = sandbox()
    await first.sandboxes.insert(r)
    await first.settings.set('limits', { maxTotal: 3 })
    await first.close()
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    const second = createSqliteStore(file)
    expect(await second.sandboxes.get(r.id, r.owner)).toEqual(r)
    expect(await second.settings.get('limits')).toEqual({ maxTotal: 3 })
    await second.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
