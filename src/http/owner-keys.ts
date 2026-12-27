/**
 * Owner-bound access keys: a person or tool (Claude Code, another MCP client) gets a key tied to one owner,
 * unlike the service-wide API keys, which let the Agentry API name any owner. Created on the admin page,
 * shown once, stored only as a SHA-256 hash (in the `owner_keys` setting), and revocable.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Store } from '../store/types.ts'

export interface OwnerKeyRecord {
  id: string
  name: string
  owner: string
  /** Hex SHA-256 of the full key. */
  hash: string
  createdAt: number
  /** Without it the key may do everything its owner may. */
  may?: KeyLimits
}

/** What a key is good for. The service checks it at each request (`refused`, `mayWindow`). */
export interface KeyLimits {
  sandboxes: boolean
  /** Windows of the person's own computers: nothing, look (watch and read), or use. */
  computers: 'no' | 'look' | 'use'
  /** Only windows of these programs, such as EXCEL.EXE; without it all that are shared. */
  apps?: string[]
}
export const LOOKS = ['no', 'look', 'use'] as const

/** Whether the key may reach a window of this program. */
export const mayWindow = (may: KeyLimits | undefined, app: string): boolean => !may?.apps || may.apps.some((a) => a.toLowerCase() === app.toLowerCase())

/** Why a request to `/v1` is more than its key may, or undefined. `looks`: it only reads a window. */
export function refused(may: KeyLimits | undefined, method: string, path: string, looks = false): string | undefined {
  if (!may) return undefined
  const [, a, id, action] = path.split('/').filter(Boolean)
  if ((a === 'sandboxes' || a === 'snapshots' || a === 'templates') && !may.sandboxes) return 'This key is not for sandboxes.'
  if (a === 'activity') return 'This key may not see what other keys did.'
  if (a !== 'computers') return undefined
  if (may.computers === 'no') return 'This key is not for your own computers.'
  if (id === 'codes' || (id && !action && method === 'DELETE')) return 'This key cannot connect or remove computers.'
  if (action === 'apps' && may.computers !== 'use') return 'This key may only look at windows, not open programs.'
  if (action === 'windows' && !looks && may.computers !== 'use') return 'This key may only look at windows, not use them.'
  return undefined
}

/** The wire form of a key (never its hash). */
export const keyToWire = (r: OwnerKeyRecord) => ({ id: r.id, object: 'owner_key', name: r.name, owner: r.owner, created_at: r.createdAt, may: r.may ?? null })

const SETTING = 'owner_keys'
export const KEY_PREFIX = 'ask_'
const sha = (key: string) => createHash('sha256').update(key).digest('hex')

export function createOwnerKeys(store: Store) {
  let cache: OwnerKeyRecord[] | undefined
  const load = async (): Promise<OwnerKeyRecord[]> => (cache ??= ((await store.settings.get(SETTING)) as OwnerKeyRecord[] | undefined) ?? [])
  const save = async (next: OwnerKeyRecord[]): Promise<void> => {
    await store.settings.set(SETTING, next.length > 0 ? next : undefined)
    cache = next
  }
  return {
    list: load,
    /** Makes a key; the plaintext is returned here and nowhere else. */
    async create(name: string, owner: string, may?: KeyLimits): Promise<{ record: OwnerKeyRecord; key: string }> {
      const key = `${KEY_PREFIX}${randomBytes(24).toString('hex')}`
      const record: OwnerKeyRecord = { id: `okey_${randomUUID().replaceAll('-', '').slice(0, 16)}`, name, owner, hash: sha(key), createdAt: Math.floor(Date.now() / 1000), ...(may ? { may } : {}) }
      await save([...(await load()), record])
      return { record, key }
    },
    /** Changes what a key may; `undefined` is everything. */
    async limit(id: string, may: KeyLimits | undefined): Promise<OwnerKeyRecord | undefined> {
      const found = (await load()).find((r) => r.id === id)
      if (!found) return undefined
      const { may: _before, ...rest } = found
      const next: OwnerKeyRecord = { ...rest, ...(may ? { may } : {}) }
      await save((await load()).map((r) => (r.id === id ? next : r)))
      return next
    },
    async revoke(id: string): Promise<boolean> {
      const all = await load()
      if (!all.some((r) => r.id === id)) return false
      await save(all.filter((r) => r.id !== id))
      return true
    },
    /** The record of a presented key, or undefined. */
    async find(key: string): Promise<OwnerKeyRecord | undefined> {
      if (!key.startsWith(KEY_PREFIX)) return undefined
      const hash = sha(key)
      return (await load()).find((r) => r.hash === hash)
    },
    /** The owner a presented key belongs to, or undefined. */
    async ownerOf(key: string): Promise<string | undefined> {
      return (await this.find(key))?.owner
    },
  }
}

export type OwnerKeys = ReturnType<typeof createOwnerKeys>
