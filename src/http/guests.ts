/**
 * Connections that stay open: a live window, the screen of a desktop, a terminal. The key is checked when one opens, so
 * each is remembered with the key and the page session it came with, and ends when that key is revoked, the person
 * signs out, or the session is over.
 */
export interface Guest { destroy(): unknown; once(event: 'close', done: () => void): unknown }
/** `key` is the id of the key, never the key itself. */
export interface CameWith { key?: string; session?: string; until?: number }

export function createGuests(now: () => number = Date.now) {
  const open = new Map<Guest, CameWith>()
  const end = (which: (by: CameWith) => boolean) => { for (const [guest, by] of [...open]) if (which(by)) guest.destroy() }
  return {
    add(guest: Guest, by: CameWith): void {
      if (by.key === undefined) return
      open.set(guest, by)
      const timer = by.until === undefined ? undefined : setTimeout(() => guest.destroy(), Math.max(0, by.until - now()))
      timer?.unref()
      guest.once('close', () => {
        clearTimeout(timer)
        open.delete(guest)
      })
    },
    endKey: (id: string) => end((by) => by.key === id),
    endSession: (id: string | undefined) => { if (id !== undefined) end((by) => by.session === id) },
  }
}
