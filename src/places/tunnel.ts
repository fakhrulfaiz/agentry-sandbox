/**
 * Reaching a machine whose provider only gives us streams into it: a listener on 127.0.0.1 of this computer, where each
 * connection becomes one stream. Nothing in the machine has to be published.
 */
import net from 'node:net'
import { Duplex } from 'node:stream'
import type WebSocket from 'ws'

export interface Reach {
  baseUrl: string
  close(): void
}

export async function listenFor(open: () => Promise<Duplex>): Promise<Reach> {
  const live = new Set<net.Socket>()
  const server = net.createServer({ allowHalfOpen: false }, (socket) => {
    live.add(socket)
    socket.on('close', () => live.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.pause()
    open().then((stream) => {
      if (socket.destroyed) return void stream.destroy()
      stream.on('error', () => socket.destroy())
      stream.on('close', () => socket.destroy())
      socket.on('close', () => stream.destroy())
      socket.pipe(stream).pipe(socket)
    }, () => socket.destroy())
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    baseUrl: `http://127.0.0.1:${String((server.address() as net.AddressInfo).port)}`,
    close() {
      server.close()
      for (const s of live) s.destroy()
    },
  }
}

/** One tunnel for each machine, made when first needed. */
export function createReaches(open: (key: string) => Promise<Reach>) {
  const made = new Map<string, Promise<Reach>>()
  return {
    of(key: string): Promise<Reach> {
      let r = made.get(key)
      if (!r) {
        r = open(key)
        made.set(key, r)
        r.catch(() => { if (made.get(key) === r) made.delete(key) })
      }
      return r
    },
    drop(key: string): void {
      const r = made.get(key)
      made.delete(key)
      r?.then((x) => x.close(), () => {})
    },
    closeAll(): void {
      for (const key of [...made.keys()]) this.drop(key)
    },
  }
}

const CHUNK = 256 * 1024

/** A WebSocket as a stream. `decode` gives the bytes of a frame, nothing for one without any, or `end`. */
export function socketStream(ws: WebSocket, wire: { encode(data: Buffer): Buffer | string; decode(frame: Buffer): Buffer | undefined | 'end' }): Duplex {
  const stream = new Duplex({
    allowHalfOpen: false,
    read() {
      ws.resume()
    },
    write(data: Buffer, _encoding, done) {
      const parts: Buffer[] = []
      for (let i = 0; i < data.length; i += CHUNK) parts.push(data.subarray(i, i + CHUNK))
      const next = (): void => {
        const part = parts.shift()
        if (!part) return done()
        ws.send(wire.encode(part), (e) => (e ? done(e) : next()))
      }
      next()
    },
    destroy(e, done) {
      ws.terminate()
      done(e)
    },
  })
  ws.on('message', (raw) => {
    let data: Buffer | undefined | 'end'
    try {
      data = wire.decode(Buffer.isBuffer(raw) ? raw : Buffer.concat(raw as Buffer[]))
    } catch (e) {
      return void stream.destroy(e as Error)
    }
    if (data === 'end') return void stream.push(null)
    if (data && data.length > 0 && !stream.push(data)) ws.pause()
  })
  ws.on('close', () => { if (!stream.destroyed) stream.push(null) })
  ws.on('error', (e) => stream.destroy(e))
  // Keeps the way open through proxies that end quiet connections.
  const beat = setInterval(() => ws.ping(), 25_000)
  beat.unref()
  ws.on('close', () => clearInterval(beat))
  return stream
}
