// Which windows are shared. This list is the wall: whatever the service asks, only a window in it is ever shown.
// It lives in memory only, so nothing is shared after a restart. The person's click adds to it, and a program they said yes
// to (apps.mjs; `of` names it). The dialogs of a shared window come and go with it.
import { randomBytes } from 'node:crypto'

/** A window can be hidden for a moment by its own program; one that stays so was closed to the icons by the clock. */
const HIDDEN_MS = 2_000
const LETTERS = 'abcdefghijklmnopqrstuvwxyz0123456789'
const newId = () => `win_${Array.from(randomBytes(8), (b) => LETTERS[b % LETTERS.length]).join('')}`

/**
 * @typedef {{ open: boolean, pid: number, exe: string | null, title: string, minimized: boolean, hidden?: boolean, width: number, height: number }} Look
 * @param {{ look(handle: number): Look, dialogsOf?(handles: number[]): { handle: number, of: number }[], onChange(): void }} deps `look` asks the system about a window as it is now.
 */
export function createShares({ look, dialogsOf = () => [], onChange, clock = Date.now }) {
  /** @type {Map<string, { id: string, handle: number, source: string, pid: number, exe: string, title: string, minimized: boolean, parent?: string, of?: string }>} */
  const shared = new Map()
  /** The window of a share, or undefined when it is closed, or its number belongs to another program by now. */
  const now = (s) => {
    const w = look(s.handle)
    return w.open && w.pid === s.pid && w.exe === s.exe ? w : undefined
  }
  const remove = (id) => {
    for (const s of [...shared.values()]) if (s.parent === id) shared.delete(s.id)
    return shared.delete(id)
  }
  const drop = (id) => { if (remove(id)) onChange() }
  function add(handle, source, parent, of) {
    const w = look(handle)
    if (!w.open || !w.exe || w.hidden) return false
    const id = newId()
    shared.set(id, { id, handle, source, pid: w.pid, exe: w.exe, title: w.title, minimized: w.minimized, ...(parent ? { parent } : {}), ...(of ? { of } : {}) })
    return true
  }
  return {
    list: () => [...shared.values()].map(({ id, handle, title, exe, minimized, parent, of }) => ({ id, handle, title, app: exe, minimized, ...(parent ? { parent } : {}), ...(of ? { of } : {}) })),
    /** Shares the window with this number. False when it cannot be. */
    tick(handle, source, of) {
      if ([...shared.values()].some((s) => s.handle === handle)) return true
      if (!add(handle, source, undefined, of)) return false
      onChange()
      return true
    },
    untick: drop,
    /** Asks again about every shared window. */
    refresh() {
      let changed = false
      for (const s of [...shared.values()]) {
        const w = now(s)
        s.hiddenAt = w?.hidden ? s.hiddenAt ?? clock() : undefined
        if (!w || (w.hidden && clock() - s.hiddenAt >= HIDDEN_MS)) {
          remove(s.id)
          changed = true
        } else if (w.title !== s.title || w.minimized !== s.minimized) {
          Object.assign(s, { title: w.title, minimized: w.minimized })
          changed = true
        }
      }
      const roots = new Map([...shared.values()].filter((s) => !s.parent).map((s) => [s.handle, s.id]))
      const open = roots.size > 0 ? dialogsOf([...roots.keys()]) : []
      for (const s of [...shared.values()]) if (s.parent && !open.some((d) => d.handle === s.handle)) changed = remove(s.id) || changed
      for (const d of open) if (![...shared.values()].some((s) => s.handle === d.handle)) changed = add(d.handle, `window:${d.handle}:0`, roots.get(d.of), shared.get(roots.get(d.of))?.of) || changed
      if (changed) onChange()
    },
    /** A shared window as it is now, for an action in it. */
    target(id) {
      const s = shared.get(id)
      const w = s && now(s)
      if (s && !w) drop(id)
      return !w || w.hidden ? undefined : { handle: s.handle, pid: w.pid, title: w.title, app: w.exe, minimized: w.minimized, width: w.width, height: w.height }
    },
    /** What to show for a share, checked at this moment; undefined when there is nothing to show. */
    source(id) {
      const s = shared.get(id)
      if (!s) return undefined
      const w = now(s)
      if (!w) return void drop(id)
      return w.minimized || w.hidden ? undefined : s.source
    },
    stop() {
      if (shared.size === 0) return
      shared.clear()
      onChange()
    },
  }
}
