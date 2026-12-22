#!/usr/bin/env node
/**
 * One command to run the service on its own (`pnpm standalone`): no Agentry, no Postgres, no settings. Its keys are
 * made on the first start and kept, with the database, in one folder. Any `AGENTRY_SANDBOX_*` variable still wins.
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'

interface Keys { key: string; admin_key: string; secret: string }

const env = process.env
const dir = env.AGENTRY_SANDBOX_DATA_DIR?.trim() || join(homedir(), '.agentry-sandbox')
const file = join(dir, 'keys.json')
mkdirSync(dir, { recursive: true, mode: 0o700 })
if (!existsSync(file)) {
  const made: Keys = { key: `sk_${randomBytes(24).toString('hex')}`, admin_key: `admin_${randomBytes(24).toString('hex')}`, secret: randomBytes(32).toString('hex') }
  writeFileSync(file, `${JSON.stringify(made, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
}
const keys = JSON.parse(readFileSync(file, 'utf8')) as Keys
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

console.log(`[agentry-sandbox] data and keys: ${dir} (in keys.json, "key" is for programs, and "admin_key" opens everything on the page)`)
await import('./main.ts')
// The part after # stays in the browser; the page signs in with it and takes it out of the address.
console.log(`[agentry-sandbox] open http://127.0.0.1:${env.AGENTRY_SANDBOX_PORT?.trim() || '3090'}/#key=${keys.admin_key}`)
