// The CUA driver (MIT, `driver/`): a program that reads, clicks and types in windows. It is started when it is first
// needed, speaks MCP over its input and output, and is ended to break off what it does.
import { spawn as start } from 'node:child_process'

const ANSWER_MS = 20_000

export class DriverGone extends Error {}

/** @param {{ path: string, home: string, args?: string[], onEnd(): void, spawn?: typeof start }} o `onEnd`: all it knew about windows is gone. */
export function createDriver({ path, home, args = [], onEnd, spawn = start }) {
  let now
  function open() {
    const child = spawn(path, ['mcp', ...args], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      env: { ...process.env, CUA_DRIVER_RS_HOME: home, CUA_DRIVER_RS_TELEMETRY_ENABLED: 'false', CUA_DRIVER_RS_UPDATE_CHECK: 'false' },
    })
    const waits = new Map()
    const me = { child, waits, next: 0 }
    now = me
    const end = () => {
      if (now === me) {
        now = undefined
        onEnd()
      }
      for (const w of waits.values()) w.fail(new DriverGone('the driver ended'))
      waits.clear()
    }
    child.on('error', end)
    child.on('exit', end)
    child.stdin.on('error', () => {})
    let text = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (part) => {
      text += part
      for (let i; (i = text.indexOf('\n')) >= 0; text = text.slice(i + 1)) {
        let m
        try { m = JSON.parse(text.slice(0, i)) } catch { continue }
        waits.get(m.id)?.done(m.result ?? { isError: true, content: [] })
        waits.delete(m.id)
      }
    })
    me.ready = ask(me, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agentry-link', version: '1' } })
      .then(() => child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'))
    return me
  }
  const ask = (me, method, params) => new Promise((resolve, reject) => {
    const id = ++me.next
    // One that does not answer hangs on a window; the next call gets a new one.
    const timer = setTimeout(() => me.child.kill(), ANSWER_MS)
    me.waits.set(id, { done: (r) => { clearTimeout(timer); resolve(r) }, fail: (e) => { clearTimeout(timer); reject(e) } })
    me.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  return {
    /** @returns {Promise<{ isError?: boolean, structuredContent?: any, content: { type: string, text?: string, data?: string }[] }>} */
    async call(name, args) {
      const me = now ?? open()
      await me.ready
      return ask(me, 'tools/call', { name, arguments: args })
    },
    stop() { now?.child.kill() },
  }
}
