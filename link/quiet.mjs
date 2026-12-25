// The person and an agent share one mouse and keyboard. Before something is done with a window in front, this waits until
// the person has not touched them for a moment: a key or click of theirs in between would send the rest somewhere else.
import { Refused } from './acting.mjs'

const CALM_MS = 1000
const MOST_MS = 10_000
const AGAIN_MS = 150
/** How exact the system's answer is. Windows counts in steps of up to 16 ms. */
const ABOUT_MS = 60
const USING = 'The person is using the mouse and keyboard right now, and this window takes that only when it is in front. Nothing was done. Wait a little and try again, or use part numbers: many buttons and fields take that without coming to the front.'

/**
 * @param {{ idle(): number | undefined | Promise<number | undefined>, wait?: (ms: number) => Promise<void>, clock?: () => number }} o
 *   `idle`: milliseconds since the last key, click or movement on this computer, also an agent's own; undefined when the system does not say.
 */
export function createQuiet({ idle, wait = (ms) => new Promise((r) => setTimeout(r, ms)), clock = Date.now }) {
  /** When the last input of an agent was over. */
  let own = -Infinity
  return {
    /** Runs `act` once the person is quiet, and remembers that its input was not theirs. */
    async run(act) {
      for (const from = clock(); ;) {
        const since = await idle()
        if (since === undefined || since >= CALM_MS || clock() - since <= own + ABOUT_MS) break
        if (clock() - from >= MOST_MS) throw new Refused(USING)
        await wait(AGAIN_MS)
      }
      try { return await act() } finally { own = clock() }
    },
  }
}
