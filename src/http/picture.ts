/**
 * What is on the screen of a desktop now, for the small pictures of the page. Looking does not count as using it: a
 * page that is left open keeps no desktop from resting. The bytes come from inside the sandbox, so only a PNG of a
 * sensible size goes on.
 */
import http from 'node:http'
import type { Duplex } from 'node:stream'
import type { SandboxService } from '../sandboxes.ts'

const SCREEN_SERVER = 6081
const MAX_BYTES = 8 * 1024 * 1024
const TIMEOUT_MS = 8_000
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function read(socket: Duplex): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const end = (png?: Buffer) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(png)
    }
    const timer = setTimeout(end, TIMEOUT_MS)
    socket.on('error', () => end())
    const req = http.request({ path: '/screen.png', headers: { host: `localhost:${String(SCREEN_SERVER)}`, connection: 'close' }, createConnection: () => socket as never }, (res) => {
      const parts: Buffer[] = []
      let size = 0
      res.on('data', (c: Buffer) => {
        size += c.length
        if (size > MAX_BYTES) end()
        else parts.push(c)
      })
      res.on('error', () => end())
      res.on('close', () => end())
      res.on('end', () => {
        const body = Buffer.concat(parts)
        end(res.statusCode === 200 && body.subarray(0, PNG.length).equals(PNG) ? body : undefined)
      })
    })
    req.on('error', () => end())
    req.end()
  })
}

/** Several pages that look at once share one picture. */
export function createPictures(service: SandboxService) {
  const taking = new Map<string, Promise<Buffer | undefined>>()
  return (owner: string, id: string): Promise<Buffer | undefined> => {
    const key = JSON.stringify([owner, id])
    const running = taking.get(key)
    if (running) return running
    const next = service.peek(owner, id, SCREEN_SERVER).then((socket) => socket && read(socket)).finally(() => taking.delete(key))
    taking.set(key, next)
    return next
  }
}
