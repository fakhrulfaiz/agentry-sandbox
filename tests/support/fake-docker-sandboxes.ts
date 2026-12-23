/**
 * A stand-in for Docker's Sandboxes API, as its OpenAPI file describes it, over TCP with short-lived tokens (the cloud)
 * or over a socket without any (the daemon of `sbx`). Sandboxes are containers of the local Docker. Unknown fields and
 * query parameters are refused, as the real one does.
 */
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import type Docker from 'dockerode'
import { WebSocketServer } from 'ws'
import { createEnsureImage } from '../../src/places/images.ts'
import { docker } from './docker.ts'

interface Box { id: string; display_name: string; status: string; labels: Record<string, string>; container: Docker.Container }

export async function startFakeSandboxes(opts: { image: string; socketPath?: string }) {
  const d = docker()
  await createEnsureImage(d)(opts.image)
  const user = 'me'
  const pat = `dckr_pat_${randomBytes(8).toString('hex')}`
  const tokens = new Set<string>()
  const boxes = new Map<string, Box>()
  const running = new Map<string, { box: Box; cmd: string[] }>()
  const calls: { call: string; body: Record<string, unknown> }[] = []

  const fail = (res: http.ServerResponse, status: number, code: string, message: string) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code, message }, _info: '' })) }
  const ok = (res: http.ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)) }
  const view = ({ container: _c, labels: _l, ...b }: Box) => b
  const only = (body: Record<string, unknown>, keys: string[]) => Object.keys(body).find((k) => !keys.includes(k))
  const allowed = (req: http.IncomingMessage) => opts.socketPath !== undefined || tokens.has((req.headers.authorization ?? '').replace(/^Bearer /u, ''))
  const exec = (b: Box, cmd: string[], stdin: boolean) => b.container.exec({ Cmd: cmd, User: 'root', AttachStdin: stdin, AttachStdout: true, AttachStderr: true })

  const server = http.createServer((req, res) => {
    void (async () => {
      const parts: Buffer[] = []
      for await (const c of req) parts.push(c as Buffer)
      const body = (parts.length > 0 ? JSON.parse(Buffer.concat(parts).toString()) : {}) as Record<string, unknown>
      const url = new URL(req.url!, 'http://x')
      calls.push({ call: `${req.method!} ${url.pathname}`, body })
      if (url.pathname === '/v2/auth/token') {
        if (body.identifier !== user || body.secret !== pat) return fail(res, 401, 'unauthorized', 'incorrect authentication credentials')
        const token = `t.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url')}.${randomBytes(6).toString('hex')}`
        tokens.add(token)
        return ok(res, 200, { access_token: token })
      }
      if (!allowed(req)) return fail(res, 401, 'unauthenticated', 'a bearer token is required')
      const [, , kind, id, act, pid, last] = url.pathname.split('/')
      if (kind !== 'sandboxes') return fail(res, 404, 'not_found', 'no such route')
      if (!id && req.method === 'GET') {
        const all = [...boxes.values()].map(view)
        const from = Number(url.searchParams.get('page_cursor') ?? 0)
        return ok(res, 200, { sandboxes: all.slice(from, from + 1), total_count: all.length, ...(from + 1 < all.length ? { next_page_cursor: String(from + 1) } : {}) })
      }
      if (!id) {
        const odd = only(body, ['display_name', 'kits', 'environment', 'labels', 'resources', 'timeout_seconds', 'on_timeout'])
        if (odd || (opts.socketPath && 'timeout_seconds' in body)) return fail(res, 400, 'unsupported', `unknown field ${odd ?? 'timeout_seconds'}`)
        const container = await d.createContainer({ Image: opts.image, Entrypoint: ['sleep', 'infinity'], Cmd: [], Labels: { 'agentry.test': 'fake-sandboxes' }, HostConfig: { Init: true } })
        await container.start()
        const b: Box = { id: `sb-${randomBytes(6).toString('hex')}`, display_name: String(body.display_name), status: 'starting', labels: body.labels as Record<string, string>, container }
        boxes.set(b.id, b)
        setTimeout(() => { b.status = 'running' }, 100)
        return ok(res, 202, view(b))
      }
      const b = boxes.get(id)
      if (!b) return fail(res, 404, 'not_found', 'no such sandbox')
      if (!act && req.method === 'GET') return ok(res, 200, view(b))
      if (!act && req.method === 'DELETE') {
        if (b.status === 'running' && url.searchParams.get('force') !== 'true') return fail(res, 409, 'conflict', 'it is running')
        boxes.delete(id)
        await b.container.remove({ force: true })
        return ok(res, 202, view({ ...b, status: 'deleting' }))
      }
      if (act === 'stop' || act === 'start') {
        if (act === 'stop') await b.container.stop({ t: 1 })
        else await b.container.start()
        b.status = act === 'stop' ? 'stopped' : 'running'
        return ok(res, 200, view(b))
      }
      if (act === 'renew-timeout' && typeof body.timeout_seconds === 'number') return ok(res, 200, view(b))
      if (act === 'exec' && !only(body, ['cmd', 'env', 'working_dir', 'user'])) {
        const e = await exec(b, body.cmd as string[], false)
        const raw = await e.start({})
        const [out, err] = [new PassThrough(), new PassThrough()]
        const [stdout, stderr]: [Buffer[], Buffer[]] = [[], []]
        out.on('data', (c: Buffer) => stdout.push(c))
        err.on('data', (c: Buffer) => stderr.push(c))
        d.modem.demuxStream(raw, out, err)
        await new Promise((r) => raw.on('end', r))
        return ok(res, 200, { exit_code: (await e.inspect()).ExitCode, stdout: Buffer.concat(stdout).toString('base64'), stderr: Buffer.concat(stderr).toString('base64'), incomplete: false })
      }
      if (act === 'processes' && !pid && !only(body, ['cmd', 'env', 'working_dir', 'user', 'pty', 'tag', 'label'])) {
        const p = `p${randomBytes(6).toString('hex')}`
        running.set(p, { box: b, cmd: body.cmd as string[] })
        return ok(res, 201, { id: p, status: 'running', last_stream_sequence: '0', label: '' })
      }
      if (last === 'signal') return ['term', 'kill'].includes(String(body.signal)) ? ok(res, 200, {}) : fail(res, 400, 'invalid_argument', 'signal')
      return fail(res, 400, 'unsupported', 'not that')
    })().catch((e: unknown) => fail(res, 500, 'internal', String(e)))
  })

  const sockets = new WebSocketServer({ noServer: true, handleProtocols: (p) => (p.has('sandboxes.v1') ? 'sandboxes.v1' : false) })
  server.on('upgrade', (req, raw, head) => {
    const p = running.get(/\/processes\/([^/]+)\/interact$/u.exec(req.url!)?.[1] ?? '')
    if (!p || !allowed(req)) return void raw.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
    sockets.handleUpgrade(req, raw, head, (ws) => {
      let input: NodeJS.WritableStream | undefined
      const early: Buffer[] = []
      ws.on('message', (m) => {
        const f = JSON.parse((m as Buffer).toString()) as { attach?: unknown; stdin?: string }
        if (f.stdin !== undefined) {
          const data = Buffer.from(f.stdin, 'base64')
          if (input) input.write(data)
          else early.push(data)
        }
        if (!f.attach) return
        void (async () => {
          const e = await exec(p.box, p.cmd, true)
          const s = await e.start({ hijack: true, stdin: true })
          const [out, err] = [new PassThrough(), new PassThrough()]
          for (const [name, from] of [['stdout', out], ['stderr', err]] as const) from.on('data', (c: Buffer) => ws.send(JSON.stringify({ chunk: { stream: name, data: c.toString('base64'), stream_sequence: '1' } })))
          d.modem.demuxStream(s, out, err)
          for (const x of early) s.write(x)
          input = s
          ws.send(JSON.stringify({ heartbeat: {} }))
          s.on('end', () => { void e.inspect().then((i) => ws.send(JSON.stringify({ exited: { exit_code: i.ExitCode ?? -1 } }))) })
          ws.on('close', () => s.destroy())
        })()
      })
    })
  })
  await new Promise<void>((r) => (opts.socketPath ? server.listen(opts.socketPath, r) : server.listen(0, '127.0.0.1', r)))
  return {
    url: opts.socketPath ? '' : `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    user, pat, boxes, calls,
    /** Tokens given out so far no longer work. */
    expire: () => tokens.clear(),
    async close() {
      for (const b of boxes.values()) await b.container.remove({ force: true }).catch(() => {})
      server.closeAllConnections()
      server.close()
    },
  }
}
