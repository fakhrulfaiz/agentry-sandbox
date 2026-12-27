// Who may control a window by hand from the page, and what each click and key may do. The service only carries the
// messages; every rule is here: the switch is on, the window is shared, the person allowed this browser at this
// computer, and each message is sealed by it (sealed.mjs).
import { parseKey } from './acting.mjs'
import { appSide } from './sealed.mjs'

const ALLOWED_MS = 12 * 3_600_000
const IDLE_MS = 120_000
/** Real mouse or keys at this computer block the page for so long. */
const PERSON_MS = 2_000
const ASK_MS = 60_000
/** After "Refuse" nobody is asked again for a while. */
const REFUSED_MS = 60_000
const LOOK_MS = 50
const MOST_BYTES = 4_096
const MOST_A_SECOND = 120
/** Moves over the limit are left out; only far more than any mouse makes ends it. */
const MOST_EVER = 600
/** Whoever sits between sees the number before it has to go on, and could begin again until it fits. So few may begin. */
const MOST_TRIES = 5
const TRY_MS = 60_000
/** The page left while its question was open. */
const LEFT_MS = 10_000
/** A button is let go when the page says nothing for so long. While one is down it speaks each second. */
const SILENT_MS = 3_000
const MOST_TEXT = 500
const HOLD = new Set(['ctrl', 'shift', 'alt'])
const part = (n) => typeof n === 'number' && n >= 0 && n <= 1
const size = (n) => Number.isInteger(n) && n > 0 && n <= 8192

/**
 * @param {{
 *   key: Promise<CryptoKeyPair>, on(): boolean,
 *   target(window: string): { handle: number, pid: number, title: string, app: string, minimized: boolean, screen?: { x: number, y: number, width: number, height: number } } | undefined,
 *   ask(question: { screen: boolean, number: string, title: string, app: string, signal: AbortSignal }): Promise<boolean>,
 *   hold(on: boolean): Promise<void>, hands: ReturnType<typeof import('./hands.mjs').createHands>,
 *   say(view: string, data: object): void, end(view: string): void,
 *   onChange(now: { window: string, handle: number, title: string, app: string } | undefined, why?: string): void,
 *   clock?: () => number, every?: (run: () => void, ms: number) => () => void,
 *   keyOf?(window: string): string | undefined, onSee?(window: string): void,
 * }} o `hold` makes agents wait. `keyOf`: opens the picture of a whole screen, for a browser that is allowed; `onSee` says that one
 *   came or went. A whole screen is seen first, and controlled only when the page asks for that.
 */
export function createControl({ key, on, target, ask, hold, hands, say, end, onChange, keyOf = () => undefined, onSee = () => {}, clock = Date.now, every = (run, ms) => { const t = setInterval(run, ms); return () => clearInterval(t) } }) {
  /** Browsers the person allowed, by their public key. In memory only: a restart forgets them. */
  let allowed = new Map()
  const views = new Map()
  /** The view that controls now, and since when the person at this computer has not touched anything. */
  let now
  let taking = false
  let asking
  let refusedUntil = 0
  let tries = []

  const tell = (v, value) => { v.out = (v.out ?? Promise.resolve()).then(async () => { if (views.get(v.id) === v) say(v.id, await v.channel.seal(value)) }).catch(() => {}) }
  function release(why) {
    if (!now) return
    const { view, stopLooking } = now
    now = undefined
    stopLooking()
    hands.letGo()
    void hold(false)
    if (views.get(view.id) === view) tell(view, { k: 'off', why })
    onChange(undefined, why)
  }
  function drop(v, why) {
    if (now?.view === v) release(why)
    if (asking?.view === v) asking.cancel.abort()
    if (views.get(v.id) !== v) return
    views.delete(v.id)
    // Whoever saw a whole screen is told why it went.
    if (v.screen && v.step === 'on' && why !== 'gone') say(v.id, { t: 'no', why })
    end(v.id)
    if (v.screen) onSee(v.window)
  }
  const refuse = (v, why) => { say(v.id, { t: 'no', why }); drop(v) }
  /** Why this window cannot be controlled at this moment; `seeing`: or this screen not be seen. */
  function not(window, seeing = false) {
    if (!seeing && !on()) return 'off'
    const w = target(window)
    return !w ? 'closed' : w.minimized ? 'minimized' : undefined
  }

  async function take(v) {
    if (now?.view === v) return
    // Whoever sees a whole screen goes on seeing it.
    const no = (why) => (v.screen ? tell(v, { k: 'off', why }) : refuse(v, why))
    if (now || taking) return no('busy')
    if (v.screen && not(v.window)) return no(not(v.window))
    taking = true
    await hold(true).finally(() => { taking = false })
    // Agents had a second to end; much may have changed.
    const why = views.get(v.id) !== v ? 'gone' : not(v.window)
    if (why) {
      void hold(false)
      if (why !== 'gone') no(why)
      return
    }
    const w = target(v.window)
    now = { view: v, used: clock(), blocked: 0, down: false, stopLooking: every(watch, LOOK_MS) }
    hands.start()
    hands.front(w)
    onChange({ window: v.window, handle: w.handle, title: w.title, app: w.app })
    tell(v, { k: 'on' })
  }
  function blockedByPerson() {
    if (hands.person()) {
      // Told each time, so the page knows how long it goes on.
      tell(now.view, { k: 'wait', ms: PERSON_MS })
      now.blocked = clock() + PERSON_MS
      now.down = false
      hands.letGo()
    }
    return now.blocked > clock()
  }
  /** Also without a message from the page: the person comes back, or the window goes. */
  function watch() {
    if (!now) return
    const why = not(now.view.window)
    if (why) return release(why)
    if (clock() - now.used > IDLE_MS) return release('idle')
    if (now.down && clock() - now.used > SILENT_MS) {
      now.down = false
      hands.letGo()
    }
    blockedByPerson()
  }

  function pointer(w, e) {
    if (!part(e.x) || !part(e.y) || !size(e.w) || !size(e.h)) throw new Error('position')
    const f = w.screen ?? hands.frame(w.handle)
    // The window has another size than in the picture that was clicked.
    if (Math.abs(f.width * e.h - f.height * e.w) > 0.02 * f.height * e.w) return undefined
    const at = { x: Math.round(f.x + e.x * (f.width - 1)), y: Math.round(f.y + e.y * (f.height - 1)) }
    return hands.under(at, w) ? at : undefined
  }
  const modifiers = (e) => {
    const list = Array.isArray(e.m) ? e.m : []
    if (list.length > 3 || list.some((m) => !HOLD.has(m))) throw new Error('modifiers')
    return list
  }
  /** One event of the page. Throws on what the page never sends. */
  function event(e) {
    if (e.k === 'back') return release('back')
    now.used = clock()
    const w = target(now.view.window)
    const why = not(now.view.window)
    if (!w || why) return release(why ?? 'closed')
    if (blockedByPerson()) return
    const lost = () => tell(now.view, { k: 'missed' })
    if (e.k === 'move' || e.k === 'down' || e.k === 'up' || e.k === 'wheel') {
      if (e.k === 'up') {
        // Where the pointer cannot go, the button is let go where it is.
        const at = pointer(w, e)
        if (at && now.down) hands.move(at)
        now.down = false
        return hands.letGo()
      }
      if (e.k === 'down' && ![0, 1, 2].includes(e.b)) throw new Error('button')
      if (e.k === 'wheel' && ![e.dx, e.dy].every((n) => Number.isInteger(n) && Math.abs(n) <= 20)) throw new Error('wheel')
      const held = modifiers(e)
      if (e.k !== 'move' && !hands.front(w)) return lost()
      const at = pointer(w, e)
      if (!at) return e.k === 'move' ? undefined : lost()
      hands.move(at)
      if (e.k === 'down') {
        now.down = true
        hands.down(e.b, held)
      } else if (e.k === 'wheel') hands.wheel(e.dx, e.dy, held)
      return
    }
    if (e.k === 'text') {
      if (typeof e.text !== 'string' || e.text === '' || e.text.length > MOST_TEXT || /[\u0000-\u001f\u007f]/.test(e.text)) throw new Error('text')
      return hands.front(w) ? hands.text(e.text) : lost()
    }
    if (e.k === 'key') {
      let k
      // The same keys as for an agent: none that leaves the window or belongs to Windows.
      try { k = parseKey(e.key) } catch { return lost() }
      return hands.front(w) ? hands.key(k.key, k.modifiers) : lost()
    }
    throw new Error('event')
  }

  /** The person allowed this browser. */
  async function allow(v) {
    v.step = 'on'
    if (!v.screen) return take(v)
    tell(v, { k: 'see', key: keyOf(v.window) })
    onSee(v.window)
  }

  async function step(v, message) {
    if (v.step === 'hi') {
      v.screen = target(v.window)?.screen !== undefined
      const why = not(v.window, v.screen)
      if (why) return refuse(v, why)
      if (message.t !== 'hi') throw new Error('hi')
      tries = tries.filter((t) => t.at > clock() - TRY_MS)
      if (tries.length >= MOST_TRIES) return refuse(v, 'busy')
      tries.push(v.mine = { at: clock() })
      v.side = await appSide(await key, v.window, message)
      v.step = 'me'
      return say(v.id, v.side.app)
    }
    if (v.step === 'me') {
      if (message.t !== 'me') throw new Error('me')
      v.channel = await v.side.check(message)
      v.step = 'asked'
      // To control a window and to see everything are two questions.
      const who = `${v.channel.who}${v.screen ? ' screen' : ''}`
      const until = allowed.get(who) ?? 0
      if (until <= clock()) {
        if ((now && !v.screen) || asking || refusedUntil > clock()) return refuse(v, 'busy')
        const w = target(v.window)
        const why = not(v.window, v.screen)
        if (why) return refuse(v, why)
        const mine = asking = { view: v, cancel: new AbortController() }
        const timer = setTimeout(() => mine.cancel.abort(), ASK_MS)
        say(v.id, { t: 'ask' })
        // Not waited for here, so that a page that leaves takes the question with it.
        void ask({ screen: v.screen, number: v.channel.number, title: w.title, app: w.app, signal: mine.cancel.signal }).catch(() => false).then(async (yes) => {
          clearTimeout(timer)
          if (asking === mine) asking = undefined
          if (views.get(v.id) !== v) {
            refusedUntil = Math.max(refusedUntil, clock() + LEFT_MS)
            return
          }
          if (!yes || mine.cancel.signal.aborted || not(v.window, v.screen)) {
            refusedUntil = clock() + REFUSED_MS
            return refuse(v, 'refused')
          }
          tries = tries.filter((t) => t !== v.mine)
          allowed.set(who, clock() + ALLOWED_MS)
          await allow(v)
        })
        return
      }
      // Only a browser that is allowed gets its try back.
      tries = tries.filter((t) => t !== v.mine)
      return allow(v)
    }
    if (v.step !== 'on') throw new Error('too early')
    const e = await v.channel.open(message)
    if (e.k === 'move' && v.count > MOST_A_SECOND) return
    if (e.k !== 'move' && ++v.acts > MOST_A_SECOND) throw new Error('too many')
    if (now?.view === v) return event(e)
    if (e.k === 'take') return take(v)
  }

  return {
    /** A message of a view of the page, in the order they came. */
    heard(id, window, data) {
      let v = views.get(id)
      if (!v) views.set(id, v = { id, window, step: 'hi', waiting: 0, second: 0, count: 0, acts: 0, last: Promise.resolve() })
      const second = Math.floor(clock() / 1000)
      if (v.second !== second) Object.assign(v, { second, count: 0, acts: 0 })
      if (typeof data !== 'string' || data.length > MOST_BYTES || ++v.count > MOST_EVER || v.waiting >= MOST_EVER) return drop(v, 'broken')
      v.waiting++
      v.last = v.last.then(async () => {
        v.waiting--
        if (views.get(id) === v) await step(v, JSON.parse(data))
      }).catch(() => drop(v, 'broken'))
      return v.last
    },
    /** The page closed this view, or its session or key is over. */
    gone(id) { const v = views.get(id); if (v) drop(v, 'gone') },
    /** Ends control and forgets every browser that was allowed. */
    stop(why = 'stopped') {
      allowed = new Map()
      asking?.cancel.abort()
      for (const v of [...views.values()]) drop(v, why)
    },
    /** Ends control, but the browser stays allowed: the computer is locked, or the person here pressed Stop on the bar. */
    pause: (why) => release(why),
    /** The connection is gone, and all views with it. */
    clear() { for (const v of [...views.values()]) drop(v, 'gone') },
    now: () => now?.view.window,
    /** Whether a browser the person allowed has this screen open. */
    sees: (window) => [...views.values()].some((v) => v.window === window && v.screen && v.step === 'on'),
    /** Something is not shared any more. */
    close(window) { for (const v of [...views.values()]) if (v.window === window) drop(v, 'closed') },
  }
}
