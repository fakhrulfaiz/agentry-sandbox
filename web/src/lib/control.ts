// Control of a window of one's own computer by hand. Everything is sealed for the app on that computer
// (link/sealed.mjs), with a key that cannot be copied out of this browser.
import { type Channel, makeKey, pageSide } from "../../../link/sealed.mjs"

/** Why it ended or never began, as the app says it. */
export type Why =
  | "off"
  | "busy"
  | "refused"
  | "closed"
  | "minimized"
  | "idle"
  | "locked"
  | "stopped"
  | "back"
  | "lost"
export type ControlState =
  | { is: "asking"; number?: string }
  | { is: "on"; waiting?: boolean }
  | { is: "over"; why: Why }

export type ControlEvent =
  | { k: "move" | "up"; x: number; y: number; w: number; h: number }
  | {
      k: "down"
      b: number
      x: number
      y: number
      w: number
      h: number
      m: string[]
    }
  | {
      k: "wheel"
      dx: number
      dy: number
      x: number
      y: number
      w: number
      h: number
      m: string[]
    }
  | { k: "text"; text: string }
  | { k: "key"; key: string }
  | { k: "back" }

/** The key of this browser. It is kept, so that the person at the computer is asked once and not each time. */
async function browserKey(): Promise<CryptoKeyPair> {
  const db = await new Promise<IDBDatabase>((done, fail) => {
    const open = indexedDB.open("agentry-link", 1)
    open.onupgradeneeded = () => open.result.createObjectStore("keys")
    open.onsuccess = () => done(open.result)
    open.onerror = () => fail(open.error)
  })
  const ask = <T>(
    mode: IDBTransactionMode,
    run: (keys: IDBObjectStore) => IDBRequest<T>
  ) =>
    new Promise<T>((done, fail) => {
      const asked = run(db.transaction("keys", mode).objectStore("keys"))
      asked.onsuccess = () => done(asked.result)
      asked.onerror = () => fail(asked.error)
    })
  const kept = await ask<CryptoKeyPair | undefined>("readonly", (keys) =>
    keys.get("browser")
  )
  if (kept) return kept
  const made = await makeKey()
  await ask("readwrite", (keys) => keys.put(made, "browser"))
  return made
}

export interface Control {
  send(event: ControlEvent): void
  end(): void
}

export function takeControl(
  url: string,
  window: string,
  say: (state: ControlState) => void
): Control {
  const socket = new WebSocket(url)
  let channel: Channel | undefined
  let over = false
  const end = (why: Why) => {
    if (over) return
    over = true
    clearTimeout(late)
    socket.close()
    say({ is: "over", why })
  }
  // One after the other: every message has the next number.
  let last: Promise<unknown> = Promise.resolve()
  const inOrder = (run: () => Promise<unknown>) => {
    last = last.then(async () => {
      if (!over) await run()
    })
    last.catch(() => end("lost"))
  }
  const sendRaw = (message: unknown) => socket.send(JSON.stringify(message))
  /** The question at that computer is open for a minute. */
  const late = setTimeout(() => end("lost"), 75_000)
  const side = browserKey().then((key) => pageSide(key, window))
  socket.onopen = () => inOrder(async () => sendRaw((await side).hi))
  socket.onmessage = ({ data }: MessageEvent<string>) =>
    inOrder(async () => {
      const m = JSON.parse(data) as { t: string; why?: Why }
      if (m.t === "no") return end(m.why ?? "lost")
      if (m.t === "app" && !channel) {
        const made = await (await side).answer(m)
        channel = made
        return sendRaw(made.me)
      }
      if (m.t === "ask") return say({ is: "asking", number: channel!.number })
      const e = (await channel!.open(m)) as {
        k: string
        why?: Why
        ms?: number
      }
      if (e.k === "on") {
        clearTimeout(late)
        say({ is: "on" })
      }
      if (e.k === "off") end(e.why ?? "lost")
      if (e.k === "wait") {
        say({ is: "on", waiting: true })
        setTimeout(() => !over && say({ is: "on" }), e.ms)
      }
    })
  socket.onclose = () => void last.finally(() => end("lost"))
  say({ is: "asking" })
  return {
    send: (event) => inOrder(async () => sendRaw(await channel!.seal(event))),
    end: () => {
      over = true
      clearTimeout(late)
      socket.close()
    },
  }
}

const NAMED: Record<string, string> = {
  Enter: "Return",
  Escape: "Escape",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
}
export const held = (e: {
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
}) =>
  [
    (e.ctrlKey || e.metaKey) && "ctrl",
    e.shiftKey && "shift",
    e.altKey && "alt",
  ].filter((m) => m !== false)

/** A key press as an event: letters as text, so that any keyboard layout works, and shortcuts as keys. */
export function pressed(e: KeyboardEvent): ControlEvent | undefined {
  const text = e.key.length === 1
  const other = e.getModifierState("AltGraph")
  if (text && (other || !(e.ctrlKey || e.metaKey || e.altKey)))
    return { k: "text", text: e.key }
  const key =
    NAMED[e.key] ??
    (/^F([1-9]|1[0-2])$/.test(e.key) ? e.key : undefined) ??
    /^(?:Key|Digit)(.)$/.exec(e.code)?.[1] ??
    (e.code === "Space" ? "Space" : undefined)
  return key ? { k: "key", key: [...held(e), key].join("+") } : undefined
}
