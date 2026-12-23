/**
 * The egress proxy. Sandboxes whose template says "only these sites" reach the internet only through
 * it. It answers HTTP proxy requests (CONNECT for HTTPS, no decryption; absolute-URI requests for plain
 * HTTP), allows what the calling sandbox's list names, and writes one JSON line per request to stdout:
 * { id, at, sandbox_id, host, port, allowed, bytes_in, bytes_out }. No paths, bodies or headers.
 *
 * The lists are files in EGRESS_DIR, one per sandbox address (`10.213.4.7.json` holding
 * { sandbox_id, sites }); the service writes and replaces them, and `{ "remove": true }` deletes one.
 * `bytes_out` is what the sandbox sent, `bytes_in` what came back.
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http'
import { connect, type Socket } from 'node:net'
import { lookup as dnsLookup } from 'node:dns/promises'
import { readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { decide, type Lookup } from './policy.ts'

interface Entry {
  sandbox_id: string
  sites: string[]
}

export interface ProxyOptions {
  /** Folder of per-sandbox lists. */
  dir: string
  /** Name resolution (default: the system's, IPv4 addresses). */
  lookup?: Lookup
  /** Where log records go (default: a JSON line on stdout). */
  log?: (record: Record<string, unknown>) => void
}

const systemLookup: Lookup = async (host) => (await dnsLookup(host, { all: true, family: 4 })).map((a) => a.address)
const clientIp = (socket: Socket) => (socket.remoteAddress ?? '').replace(/^::ffff:/, '')

export function createProxy(opts: ProxyOptions): Server {
  const lookup = opts.lookup ?? systemLookup
  let seq = 0
  const runId = Date.now().toString(36)
  const log = opts.log ?? ((record) => process.stdout.write(`${JSON.stringify(record)}\n`))
  let table = new Map<string, Entry>()
  let loadedAt = 0

  function load(): void {
    loadedAt = Date.now()
    const next = new Map<string, Entry>()
    let files: string[] = []
    try {
      files = readdirSync(opts.dir).filter((f) => f.endsWith('.json'))
    } catch {
      return
    }
    for (const file of files) {
      const path = `${opts.dir}/${file}`
      try {
        const data = JSON.parse(readFileSync(path, 'utf8')) as { remove?: boolean; sandbox_id?: unknown; sites?: unknown }
        if (data.remove === true) unlinkSync(path)
        else if (typeof data.sandbox_id === 'string' && Array.isArray(data.sites)) next.set(file.slice(0, -5), { sandbox_id: data.sandbox_id, sites: data.sites.filter((s): s is string => typeof s === 'string') })
      } catch {
        // Half-written or unreadable: keep the previous entry for this address until the next read.
        const old = table.get(file.slice(0, -5))
        if (old) next.set(file.slice(0, -5), old)
      }
    }
    table = next
  }
  /** The entry for a caller; a miss re-reads the folder (at most every 200 ms) so a fresh list applies at once. */
  function entryOf(ip: string): Entry | undefined {
    if (!table.has(ip) && Date.now() - loadedAt > 200) load()
    return table.get(ip)
  }
  load()
  const timer = setInterval(load, 1000)
  timer.unref()

  const record = (ip: string, host: string, port: number, allowed: boolean, bytesIn: number, bytesOut: number) =>
    log({ id: `${runId}-${String(seq++)}`, at: Date.now(), sandbox_id: table.get(ip)?.sandbox_id ?? '', host, port, allowed, bytes_in: bytesIn, bytes_out: bytesOut })

  const server = createServer((req, res) => {
    void (async () => {
      const ip = clientIp(req.socket)
      let url: URL
      try {
        url = new URL(req.url ?? '')
      } catch {
        res.writeHead(400).end('This is an HTTP proxy: send absolute-URI requests or CONNECT.')
        return
      }
      if (url.protocol !== 'http:') {
        res.writeHead(400).end('Only http: URLs are proxied this way; use CONNECT for https.')
        return
      }
      const host = url.hostname
      const port = url.port ? Number(url.port) : 80
      const entry = entryOf(ip)
      const d = entry ? await decide(entry.sites, host, port, lookup) : ({ allowed: false } as const)
      if (!d.allowed) {
        record(ip, host, port, false, 0, 0)
        res.writeHead(403, { 'content-type': 'text/plain' }).end(`Agentry: ${host} is not on this sandbox's list of allowed sites.\n`)
        return
      }
      const headers = { ...req.headers }
      delete headers['proxy-connection']
      delete headers['proxy-authorization']
      let bytesIn = 0
      let bytesOut = 0
      let done = false
      const finish = () => {
        if (done) return
        done = true
        record(ip, host, port, true, bytesIn, bytesOut)
      }
      const upstream = httpRequest({ host: d.ip, port, method: req.method, path: `${url.pathname}${url.search}`, headers }, (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers)
        up.on('data', (c: Buffer) => { bytesIn += c.length })
        up.pipe(res)
        up.on('end', finish)
      })
      req.on('data', (c: Buffer) => { bytesOut += c.length })
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502).end()
        else res.destroy()
        finish()
      })
      res.on('close', finish)
      req.pipe(upstream)
    })()
  })

  server.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
    void (async () => {
      const ip = clientIp(client)
      const m = /^([^:\[\]]+):(\d{1,5})$/.exec(req.url ?? '')
      const host = m?.[1] ?? (req.url ?? '')
      const port = m ? Number(m[2]) : 0
      const entry = m ? entryOf(ip) : undefined
      const d = entry ? await decide(entry.sites, host, port, lookup) : ({ allowed: false } as const)
      if (!d.allowed) {
        record(ip, host, port, false, 0, 0)
        client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
        return
      }
      let bytesIn = 0
      let bytesOut = head.length
      let done = false
      const finish = () => {
        if (done) return
        done = true
        record(ip, host, port, true, bytesIn, bytesOut)
        client.destroy()
        upstream.destroy()
      }
      const upstream = connect({ host: d.ip, port }, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstream.write(head)
        client.on('data', (c: Buffer) => { bytesOut += c.length })
        upstream.on('data', (c: Buffer) => { bytesIn += c.length })
        client.pipe(upstream)
        upstream.pipe(client)
      })
      upstream.setTimeout(10 * 60_000, finish)
      upstream.on('error', () => {
        if (!done && bytesIn === 0 && bytesOut === head.length) client.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
        finish()
      })
      upstream.on('close', finish)
      client.on('error', finish)
      client.on('close', finish)
    })()
  })
  server.on('clientError', (_e, socket) => socket.destroy())
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.EGRESS_PORT ?? 3128)
  createProxy({ dir: process.env.EGRESS_DIR ?? '/run/egress' }).listen(port, '0.0.0.0', () => process.stdout.write(`${JSON.stringify({ started: true, port })}\n`))
}
