#!/usr/bin/env node
/**
 * One command to run the service on its own (`pnpm standalone`): no Agentry, no Postgres, no settings. Its keys are
 * made on the first start and kept, with the database, in one folder. Any `AGENTRY_SANDBOX_*` variable still wins.
 */
import { createHash } from 'node:crypto'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { keysFile } from './keys-file.ts'

const env = process.env
const { dir, keys } = keysFile()
const hash = (key: string) => `sha256:${createHash('sha256').update(key).digest('hex')}`

const defaults: Record<string, string> = {
  AGENTRY_SANDBOX_DATA_DIR: dir,
  AGENTRY_SANDBOX_DATABASE_URL: `sqlite:${join(dir, 'sandbox.db')}`,
  AGENTRY_SANDBOX_API_KEYS: hash(keys.key),
  AGENTRY_SANDBOX_ADMIN_KEYS: hash(keys.admin_key),
  AGENTRY_SANDBOX_SECRET: keys.secret,
  AGENTRY_SANDBOX_DEFAULT_OWNER: userInfo().username,
  AGENTRY_SANDBOX_SNAPSHOT_DIR: join(dir, 'snapshots'),
  AGENTRY_SANDBOX_THIS_COMPUTER: 'on',
  // Only the Agentry API needs its helper inside every sandbox.
  AGENTRY_SANDBOX_DSH_RUNTIME_IMAGE: 'none',
  // The limits are for one person here, not one of many.
  AGENTRY_SANDBOX_MAX_PER_OWNER: '20',
  AGENTRY_SANDBOX_MAX_RUNNING_PER_OWNER: '5',
}
for (const [name, value] of Object.entries(defaults)) if (!env[name]?.trim()) env[name] = value

console.log(`[agentry-sandbox] data and keys: ${dir} (pnpm show-token prints the token to sign in with)`)
await import('./main.ts')
// The part after # stays in the browser; the page signs in with it and takes it out of the address.
const page = env.AGENTRY_SANDBOX_PUBLIC_URL?.trim().replace(/\/+$/, '') || `http://127.0.0.1:${env.AGENTRY_SANDBOX_PORT?.trim() || '3090'}`
console.log(`[agentry-sandbox] open ${page}/#key=${keys.admin_key}`)
