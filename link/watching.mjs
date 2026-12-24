// Which shared windows somebody watches, and the capture of each. A capture that ends is started again while the window
// can be shown: windows are minimized, closed and resized all the time.
const AGAIN_MS = 1_500

/**
 * @param {{ source(id: string): string | undefined, start(id: string, source: string): void, end(id: string): void, whole(id: string): void, gone(id: string): void, onChange(): void }} o
 */
export function createWatching({ source, start, end, whole, gone, onChange }) {
  /** @type {Map<string, { running: boolean, timer?: ReturnType<typeof setTimeout> }>} */
  const watched = new Map()
  function run(id) {
    const w = watched.get(id)
    if (!w || w.running) return
    clearTimeout(w.timer)
    const from = source(id)
    // `source` may have found the window closed, which ends the watching.
    if (watched.get(id) !== w) return
    if (from === undefined) return gone(id)
    w.running = true
    start(id, from)
  }
  return {
    ids: () => [...watched.keys()],
    watch(id) {
      if (watched.has(id)) return whole(id)
      watched.set(id, { running: false })
      onChange()
      run(id)
    },
    unwatch(id) {
      const w = watched.get(id)
      if (!w) return
      clearTimeout(w.timer)
      watched.delete(id)
      if (w.running) end(id)
      onChange()
    },
    whole(id) { if (watched.get(id)?.running) whole(id); else run(id) },
    /** The shares changed: ends what is not shared or minimized, and starts what can be shown again. */
    update(shown) {
      for (const [id, w] of [...watched]) {
        const s = shown.find((x) => x.id === id)
        if (!s) this.unwatch(id)
        else if (s.minimized && w.running) {
          w.running = false
          end(id)
        } else if (!s.minimized) run(id)
      }
    },
    /** The capture stopped by itself. */
    ended(id) {
      const w = watched.get(id)
      if (!w?.running) return
      w.running = false
      gone(id)
      w.timer = setTimeout(() => run(id), AGAIN_MS)
    },
    clear() { for (const id of [...watched.keys()]) this.unwatch(id) },
  }
}
