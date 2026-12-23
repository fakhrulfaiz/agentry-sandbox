/**
 * A stand-in for Daytona's API, as its OpenAPI files describe it: sandboxes are containers of the local Docker, with
 * the toolbox (upload, execute) and a preview address for envd that wants the sandbox's token. Stopping one ends its
 * programs and its token, as Daytona does.
 */
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { pack } from 'tar-stream'
import type Docker from 'dockerode'
import { createEnsureImage } from '../../src/places/images.ts'
import { docker } from './docker.ts'

interface Box { id: string; state: string; labels: Record<string, string>; networkBlockAll: boolean; token: string; container: Docker.Container; proxy: http.Server; previewUrl: string }

export interface FakeDaytona {
  url: string
  apiKey: string
  boxes: Map<string, Box>
  /** `METHOD /path` of each call, with its JSON body. */
  calls: { call: string; body: Record<string, unknown> }[]
  /** The next call answers with this instead. */
  failNext(status: number, headers?: Record<string, string>): void
  close(): Promise<void>
}

const listen = (s: http.Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${String((s.address() as AddressInfo).port)}`)))

export async function startFakeDaytona(opts: { user?: string } = {}): Promise<FakeDaytona> {
  const apiKey = `dtn_${randomBytes(12).toString('hex')}`
  const d = docker()
  const boxes = new Map<string, Box>()
  const calls: FakeDaytona['calls'] = []
  let failure: { status: number; headers: Record<string, string> } | undefined

  const view = (b: Box) => ({ id: b.id, state: b.state, labels: b.labels, networkBlockAll: b.networkBlockAll, toolboxProxyUrl: `${url}/toolbox` })
  const exec = async (b: Box, command: string) => {
    // Without a shell of its own, so a command that needs one must bring it.
    const args = /^sh -c ([\s\S]+)$/.exec(command)
    if (!args) return { exitCode: 127, result: 'not a command' }
    const e = await b.container.exec({ Cmd: ['sh', '-c', command], AttachStdout: true, AttachStderr: true, ...(opts.user ? { User: opts.user } : {}) })
    const s = await e.start({})
    const parts: Buffer[] = []
    for await (const c of s as AsyncIterable<Buffer>) parts.push(c)
    return { exitCode: (await e.inspect()).ExitCode ?? 0, result: Buffer.concat(parts).toString('utf8') }
  }

  async function create(body: { image: string; labels: Record<string, string>; networkBlockAll?: boolean }): Promise<Box> {
    await createEnsureImage(d)(body.image)
    const container = await d.createContainer({ Image: body.image, Entrypoint: ['sleep', 'infinity'], Cmd: [], Labels: { 'agentry.test': 'fake-daytona' }, ExposedPorts: { '49983/tcp': {} }, HostConfig: { Init: true, PortBindings: { '49983/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] } } })
    await container.start()
    const id = randomBytes(8).toString('hex')
    const proxy = http.createServer((req, res) => {
      const b = boxes.get(id)
      if (!b || b.state !== 'started') return void res.writeHead(400).end('not started')
      if (req.headers['x-daytona-preview-token'] !== b.token) return void res.writeHead(401).end('unauthorized')
      void b.container.inspect().then((i) => {
        const port = i.NetworkSettings.Ports['49983/tcp']?.[0]?.HostPort
        const { 'x-daytona-preview-token': _t, ...headers } = req.headers
        const up = http.request({ port, host: '127.0.0.1', path: req.url, method: req.method, headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res) })
        up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end() })
        res.on('close', () => up.destroy())
        req.pipe(up)
      })
    })
    const b: Box = { id, state: 'started', labels: body.labels, networkBlockAll: body.networkBlockAll ?? false, token: randomBytes(12).toString('hex'), container, proxy, previewUrl: await listen(proxy) }
    boxes.set(id, b)
    return b
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const u = new URL(req.url ?? '/', 'http://x')
      const raw: Buffer[] = []
      for await (const c of req as AsyncIterable<Buffer>) raw.push(c)
      const bytes = Buffer.concat(raw)
      const body = (req.headers['content-type'] === 'application/json' && bytes.length > 0 ? JSON.parse(bytes.toString('utf8')) : {}) as Record<string, unknown>
      const json = (status: number, v: unknown, headers: Record<string, string> = {}) => void res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(v))
      calls.push({ call: `${req.method!} ${u.pathname}`, body })
      if (req.headers.authorization !== `Bearer ${apiKey}`) return json(401, { message: 'Invalid credentials' })
      if (failure) {
        const f = failure
        failure = undefined
        return json(f.status, { message: `no, ${apiKey}` }, f.headers)
      }
      if (u.pathname === '/sandbox' && req.method === 'POST') {
        const file = (body.buildInfo as { dockerfileContent: string } | undefined)?.dockerfileContent
        if ((file === undefined) === (body.snapshot === undefined)) return json(400, { message: 'name a snapshot or build info' })
        if (body.snapshot !== undefined && (body.cpu ?? body.memory ?? body.disk) !== undefined) return json(400, { message: 'Cannot specify Sandbox resources when using a snapshot' })
        const b = await create({ image: file ? /^FROM (\S+)\n/.exec(file)![1]! : 'debian:bookworm-slim', labels: body.labels as Record<string, string>, networkBlockAll: body.networkBlockAll === true })
        // It is not ready in the first answer.
        return json(200, { ...view(b), state: 'pulling_snapshot' })
      }
      if (u.pathname === '/sandbox') {
        const want = JSON.parse(u.searchParams.get('labels') ?? '{}') as Record<string, string>
        const all = [...boxes.values()].filter((b) => Object.entries(want).every(([k, v]) => b.labels[k] === v))
        // One on each page.
        const at = Number(u.searchParams.get('cursor') ?? 0)
        return json(200, { items: all.slice(at, at + 1).map(view), nextCursor: at + 1 < all.length ? String(at + 1) : null })
      }
      const tool = /^\/toolbox\/(\w+)\/(.+)$/.exec(u.pathname)
      const m = /^\/sandbox\/(\w+)(?:\/(.+))?$/.exec(u.pathname)
      const b = boxes.get((tool ?? m)?.[1] ?? '')
      if (!b) return json(404, { message: 'Sandbox not found' })
      if (tool) {
        if (b.state !== 'started') return json(400, { message: 'not started' })
        if (tool[2] === 'process/execute') return json(200, await exec(b, String(body.command)))
        if (tool[2] === 'files/upload-v2') {
          const p = pack()
          p.entry({ name: u.searchParams.get('path')!.slice(1), mode: 0o644, ...(opts.user ? { uid: 1000, gid: 1000 } : {}) }, bytes)
          p.finalize()
          await b.container.putArchive(p as unknown as NodeJS.ReadableStream, { path: '/' })
          return json(200, {})
        }
        return json(404, {})
      }
      const action = m![2]
      if (!action && req.method === 'GET') return json(200, view(b))
      if (!action && req.method === 'DELETE') {
        boxes.delete(b.id)
        b.proxy.close()
        await b.container.remove({ force: true })
        return json(200, { ...view(b), state: 'destroying' })
      }
      if (action === 'stop') {
        await b.container.stop({ t: 0 })
        b.state = 'stopped'
        return json(200, view(b))
      }
      if (action === 'start') {
        await b.container.start()
        b.state = 'started'
        b.token = randomBytes(12).toString('hex')
        return json(200, view(b))
      }
      if (action === 'ports/49983/preview-url') return json(200, { sandboxId: b.id, url: b.previewUrl, token: b.token })
      if (action === 'last-activity') return void res.writeHead(201).end()
      if (action === 'network-settings') {
        b.networkBlockAll = body.networkBlockAll === true
        return json(200, view(b))
      }
      json(404, {})
    })().catch((e: unknown) => { if (!res.headersSent) res.writeHead(500); res.end(String(e)) })
  })
  const url = await listen(server)
  return {
    url, apiKey, boxes, calls,
    failNext(status, headers = {}) { failure = { status, headers } },
    async close() {
      for (const b of boxes.values()) {
        b.proxy.closeAllConnections()
        b.proxy.close()
        await b.container.remove({ force: true }).catch(() => {})
      }
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    },
  }
}
