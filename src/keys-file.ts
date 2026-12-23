/** The keys of `pnpm standalone`, in one file. Made the first time, and the same after that. */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface Keys { key: string; admin_key: string; secret: string }

export function keysFile(): { dir: string; keys: Keys } {
  const dir = process.env.AGENTRY_SANDBOX_DATA_DIR?.trim() || join(homedir(), '.agentry-sandbox')
  const file = join(dir, 'keys.json')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!existsSync(file)) {
    const made: Keys = { key: `sk_${randomBytes(24).toString('hex')}`, admin_key: `admin_${randomBytes(24).toString('hex')}`, secret: randomBytes(32).toString('hex') }
    writeFileSync(file, `${JSON.stringify(made, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
  }
  return { dir, keys: JSON.parse(readFileSync(file, 'utf8')) as Keys }
}
