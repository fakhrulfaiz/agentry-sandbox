// Where this computer is connected: the address in a file, the key protected by Windows (safeStorage) for this user.
// And the person's settings, in a file beside it.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function createKeep({ dir, safeStorage }) {
  const file = join(dir, 'connection.json')
  const other = join(dir, 'settings.json')
  const programs = join(dir, 'programs.json')
  /**
   * `front`: a window may come to the front for a moment when it takes a click or key only there.
   * `paste`: an agent may paste what the person copied. `apps`: an agent may ask for a program.
   */
  let settings = { front: true, paste: false, apps: false }
  try {
    const { front, paste, apps } = JSON.parse(readFileSync(other, 'utf8'))
    settings = { front: front !== false, paste: paste === true, apps: apps === true }
  } catch { /* none yet */ }
  return {
    settings: () => settings,
    set(changed) {
      settings = { ...settings, ...changed }
      mkdirSync(dir, { recursive: true })
      writeFileSync(other, JSON.stringify(settings))
    },
    /** Programs that others opened, for apps.mjs. */
    programs: {
      read() { try { return JSON.parse(readFileSync(programs, 'utf8')) } catch { return [] } },
      write(list) {
        mkdirSync(dir, { recursive: true })
        writeFileSync(programs, JSON.stringify(list))
      },
    },
    read() {
      try {
        const { origin, name, key } = JSON.parse(readFileSync(file, 'utf8'))
        return { origin, name, key: safeStorage.decryptString(Buffer.from(key, 'base64')) }
      } catch {
        return undefined
      }
    },
    write({ origin, name, key }) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(file, JSON.stringify({ origin, name, key: safeStorage.encryptString(key).toString('base64') }), { mode: 0o600 })
    },
    forget: () => rmSync(file, { force: true }),
  }
}
