// A whole display, for the person alone: they tick it here, and see it in a browser they allow. It is a list of its own, so
// that nothing an agent can ask for ever finds it (shares.mjs is theirs). Off after each start.
import { createCipheriv, randomBytes } from 'node:crypto'

/** One that nobody watches for this long is not shared any more. */
const UNSEEN_MS = 60 * 60_000
const LETTERS = 'abcdefghijklmnopqrstuvwxyz0123456789'
const newId = () => `win_${Array.from(randomBytes(8), (b) => LETTERS[b % LETTERS.length]).join('')}`

/**
 * @typedef {{ display: string, source: string, title: string, bounds: { x: number, y: number, width: number, height: number } }} Display `bounds`: in pixels of the system.
 * @param {{ onChange(): void, now?: () => number }} o
 */
export function createDisplays({ onChange, now = Date.now }) {
  /** @type {Map<string, Display & { id: string, key: Buffer, sent: number, seen: number }>} */
  const shared = new Map()
  const find = (display) => [...shared.values()].find((s) => s.display === display)
  return {
    has: (id) => shared.has(id),
    list: () => [...shared.values()].map(({ id, display, title }) => ({ id, display, title })),
    /** @param {Display} d */
    tick(d) {
      if (find(d.display)) return
      const id = newId()
      shared.set(id, { ...d, id, key: randomBytes(32), sent: 0, seen: now() })
      onChange()
    },
    untick(id) { if (shared.delete(id)) onChange() },
    source: (id) => shared.get(id)?.source,
    /** For control by hand: where it is on the desktop, instead of a window. */
    target(id) {
      const s = shared.get(id)
      return s && { handle: 0, pid: 0, title: s.title, app: 'Whole screen', minimized: false, screen: s.bounds }
    },
    /** Opens the picture; only a browser the person allowed is told. */
    keyOf: (id) => shared.get(id)?.key.toString('base64'),
    /** The picture so that only such a browser can see it, not the service that passes it on. */
    seal(id, data) {
      const s = shared.get(id)
      if (!s) return undefined
      const iv = Buffer.alloc(12)
      iv.writeBigUInt64BE(BigInt(s.sent++), 4)
      const cipher = createCipheriv('aes-256-gcm', s.key, iv)
      return Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()])
    },
    /** `watched`: the ids somebody sees now. `there`: the displays of this computer now. */
    refresh(watched, there) {
      let changed = false
      for (const s of [...shared.values()]) {
        if (watched.includes(s.id)) s.seen = now()
        const d = there.find((x) => x.display === s.display)
        if (d) Object.assign(s, { source: d.source, bounds: d.bounds })
        if (!d || now() - s.seen > UNSEEN_MS) changed = shared.delete(s.id) || changed
      }
      if (changed) onChange()
    },
    stop() {
      if (shared.size === 0) return
      shared.clear()
      onChange()
    },
  }
}
