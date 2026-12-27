// The one connection to the service. It is opened from here, never the other way round, and opened again when it ends.
const FIRST_MS = 1_000
const LONGEST_MS = 30_000
/** The service asks for a sign of life every 20 seconds; without one for this long the line is dead. */
const SILENT_MS = 50_000

/**
 * @param {{ WebSocket: any, origin: string, key: string, path?: string, headers?: Record<string, string>, before?(): Promise<string | undefined>, onMessage(m: any): void,
 *   onState(s: 'connecting' | 'connected' | 'removed', why?: string): void }} o `before` runs before each try, and the key is not sent when it answers why not. `why`: the reason there is no connection.
 */
export function createConnection({ WebSocket, origin, key, path = '/v1/computers/socket', headers = {}, before, onMessage, onState }) {
  let socket, timer, silence
  let wait = FIRST_MS
  let over = false
  let why
  const heard = () => {
    clearTimeout(silence)
    silence = setTimeout(() => socket?.terminate(), SILENT_MS)
  }
  const end = (state) => {
    over = true
    clearTimeout(timer)
    clearTimeout(silence)
    if (state) onState(state)
  }
  const later = () => {
    onState('connecting', why)
    timer = setTimeout(open, wait)
    wait = Math.min(wait * 2, LONGEST_MS)
  }
  async function open() {
    onState('connecting', why)
    if (before) {
      why = await before().catch(() => 'It does not answer.')
      if (over) return
      if (why) return later()
    }
    const ws = new WebSocket(`${origin.replace(/^http/, 'ws')}${path}`, { headers: { ...headers, authorization: `Bearer ${key}` }, perMessageDeflate: false, handshakeTimeout: 10_000 })
    socket = ws
    ws.on('open', () => {
      wait = FIRST_MS
      why = undefined
      heard()
      onState('connected')
    })
    ws.on('ping', heard)
    ws.on('message', (data, binary) => {
      heard()
      if (binary) return
      let m
      try { m = JSON.parse(String(data)) } catch { return }
      onMessage(m)
    })
    ws.on('unexpected-response', (_req, res) => {
      // The key is not good any more. Everything else may pass.
      if (res.statusCode === 401) {
        end('removed')
        return ws.terminate()
      }
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (part) => { if (text.length < 10_000) text += part })
      res.on('error', () => {})
      res.on('close', () => {
        try { why = String(JSON.parse(text).error.message).slice(0, 300) } catch { why = undefined }
        ws.terminate()
      })
    })
    ws.on('error', () => {})
    ws.on('close', (code) => {
      clearTimeout(silence)
      if (over) return
      if (code === 4001) return end('removed')
      later()
    })
  }
  void open()
  const ready = () => socket?.readyState === 1
  return {
    say(m) { if (ready()) socket.send(JSON.stringify(m)) },
    /** False when the line is full: this picture is left out. */
    picture(data) {
      if (!ready() || socket.bufferedAmount > 4 * 1024 * 1024) return false
      socket.send(data)
      return true
    },
    close() {
      end()
      socket?.close(1000)
    },
  }
}

/** Trades the code from the page for the key of this computer. */
export async function link({ fetch, origin, code, name }) {
  let res
  try {
    res = await fetch(`${origin}/v1/computers/link`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name }), redirect: 'error', signal: AbortSignal.timeout(15_000) })
  } catch {
    return { problem: `Nothing answers at ${origin}. Is Agentry Sandbox running there?` }
  }
  const body = await res.json().catch(() => undefined)
  if (res.ok && typeof body?.key === 'string') return { id: body.id, name: body.name, key: body.key }
  if (res.status === 404 || !body) return { problem: 'This Agentry Sandbox is too old, or it is something else.' }
  return { problem: body.error?.message ?? `The service answered ${res.status}.` }
}
