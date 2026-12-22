/**
 * The envd protocol for this computer, without envd: runs commands and reads and writes files as the user the service
 * runs as. envd itself needs root to start a process and listens on every network interface; this listens on
 * 127.0.0.1 only and wants its token from the first request. It is not a sandbox: a command can do whatever that
 * user can. Terminals (PTY) and watching folders are not offered and answer `unimplemented`.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import { createWriteStream, type Stats } from 'node:fs'
import { lstat, mkdir, open, readdir, readlink, rename, rm } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Code, ConnectError } from '@connectrpc/connect'
import { connectNodeAdapter } from '@connectrpc/connect-node'
import { FileType, Filesystem } from './gen/filesystem/filesystem_pb.js'
import { Process, Signal } from './gen/process/process_pb.js'

/** What a command gets of the service's own environment: never its keys, its secret or its database. */
const PASSED = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_.*|TZ|TERM|TMPDIR|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_.*|DBUS_SESSION_BUS_ADDRESS|SSH_AUTH_SOCK)$/
/** Output waiting for a slow reader, in chunks: above the first the program is held, below the second it goes on. */
const HOLD_AT = 256
const RELEASE_AT = 64

type Output = { case: 'stdout' | 'stderr'; value: Uint8Array<ArrayBuffer> }
type Event = { case: 'start'; value: { pid: number } } | { case: 'data'; value: { output: Output } } | { case: 'end'; value: { exitCode: number; exited: boolean; status: string } }

interface Proc {
  child: ChildProcess
  pid: number
  tag?: string
  config: { cmd: string; args: string[]; envs: Record<string, string>; cwd?: string }
  readers: Set<Reader>
}

/** One listener's queue of a program's events. */
class Reader {
  readonly queue: Event[] = []
  #wake: (() => void) | undefined
  push(e: Event) {
    this.queue.push(e)
    this.#wake?.()
  }
  async next(signal: AbortSignal): Promise<Event | undefined> {
    while (this.queue.length === 0) {
      if (signal.aborted) return undefined
      await new Promise<void>((done) => {
        const wake = () => {
          signal.removeEventListener('abort', wake)
          this.#wake = undefined
          done()
        }
        this.#wake = wake
        signal.addEventListener('abort', wake)
      })
    }
    return this.queue.shift()
  }
}

export interface LocalEnvd {
  baseUrl: string
  /** Ends every program started through it (and what those started, unless it left their process group), then closes. */
  close(): Promise<void>
}

export async function startLocalEnvd(opts: { token: string; workdir: string }): Promise<LocalEnvd> {
  const procs = new Map<number, Proc>()
  /** Process groups whose first program ended while others in it (`server &`) still run: they end with the sandbox. */
  const left = new Set<number>()
  let workdir = opts.workdir
  let envVars: Record<string, string> = {}
  let closing = false

  const pathOf = (p: string) => (p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : resolve(homedir(), p))
  const problem = (e: unknown): ConnectError => {
    if (e instanceof ConnectError) return e
    const code = (e as NodeJS.ErrnoException).code
    const message = e instanceof Error ? e.message : String(e)
    if (code === 'ENOENT') return new ConnectError(message, Code.NotFound)
    if (code === 'EEXIST') return new ConnectError(message, Code.AlreadyExists)
    if (code === 'EACCES' || code === 'EPERM') return new ConnectError(message, Code.PermissionDenied)
    if (code === 'ENOTDIR' || code === 'EISDIR') return new ConnectError(message, Code.InvalidArgument)
    return new ConnectError(message, Code.Internal)
  }
  const answering = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (e) {
      throw problem(e)
    }
  }

  // ---- programs ----

  /** Signals a whole group (0 only looks); false when nothing of it is left. */
  const signalGroup = (pid: number, signal: NodeJS.Signals | 0): boolean => {
    try {
      process.kill(-pid, signal)
      return true
    } catch {
      return false
    }
  }
  const kill = (p: Proc, signal: NodeJS.Signals) => signalGroup(p.pid, signal)
  /** Forgets groups that have ended, so that a number used again by the system is never taken for ours. */
  const prune = () => {
    for (const pid of left) if (!signalGroup(pid, 0)) left.delete(pid)
  }
  const settle = (p: Proc) => {
    const longest = Math.max(0, ...[...p.readers].map((r) => r.queue.length))
    for (const s of [p.child.stdout, p.child.stderr]) {
      if (longest > HOLD_AT) s?.pause()
      else if (longest < RELEASE_AT) s?.resume()
    }
  }
  const find = (selector: { case?: string; value?: number | string } | undefined): Proc => {
    const p = selector?.case === 'tag' ? [...procs.values()].find((x) => x.tag === selector.value) : procs.get(Number(selector?.value))
    if (!p) throw new ConnectError('no such process', Code.NotFound)
    return p
  }
  async function* events(p: Proc, reader: Reader, signal: AbortSignal) {
    try {
      yield { event: { event: { case: 'start' as const, value: { pid: p.pid } } } }
      for (;;) {
        const e = await reader.next(signal)
        if (!e) return
        settle(p)
        yield { event: { event: e } }
        if (e.case === 'end') return
      }
    } finally {
      p.readers.delete(reader)
      settle(p)
    }
  }
  const write = (p: Proc, data: Uint8Array) =>
    new Promise<void>((done, fail) => {
      if (!p.child.stdin?.writable) return fail(new ConnectError('the process takes no more input', Code.FailedPrecondition))
      p.child.stdin.write(data, (e) => (e ? fail(problem(e)) : done()))
    })
  const inputOf = (input: { input: { case?: string; value?: Uint8Array } } | undefined): Uint8Array => {
    if (input?.input.case !== 'stdin' || !input.input.value) throw new ConnectError('only standard input can be written on this computer', Code.Unimplemented)
    return input.input.value
  }

  async function begin(config: Proc['config'], tag: string | undefined, stdin: boolean): Promise<{ p: Proc; reader: Reader }> {
    if (closing) throw new ConnectError('the sandbox is stopping', Code.Unavailable)
    prune()
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => PASSED.test(k)))
    const child = spawn(config.cmd, config.args, {
      cwd: config.cwd ? pathOf(config.cwd) : workdir,
      env: { ...inherited, ...envVars, ...config.envs },
      stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      // A group of its own, so that everything it starts can be ended with it.
      detached: true,
    })
    const reader = new Reader()
    const p: Proc = { child, pid: child.pid ?? 0, config, readers: new Set([reader]), ...(tag !== undefined ? { tag } : {}) }
    const tell = (e: Event) => {
      for (const r of p.readers) r.push(e)
    }
    const data = (kind: Output['case']) => (b: Buffer) => {
      tell({ case: 'data', value: { output: { case: kind, value: new Uint8Array(b) } } })
      settle(p)
    }
    child.stdout?.on('data', data('stdout'))
    child.stderr?.on('data', data('stderr'))
    child.stdin?.on('error', () => {})
    // 'close' comes after both outputs ended, so nothing is lost behind the end event.
    child.on('close', (code, signal) => {
      procs.delete(p.pid)
      if (signalGroup(p.pid, 0)) left.add(p.pid)
      tell({ case: 'end', value: { exitCode: code ?? -1, exited: code !== null, status: code === null ? `signal: ${String(signal)}` : `exit status ${String(code)}` } })
    })
    await new Promise<void>((done, fail) => {
      child.once('spawn', done)
      child.once('error', (e) => fail(new ConnectError(`could not start ${config.cmd}: ${e.message}`, Code.InvalidArgument)))
    })
    procs.set(p.pid, p)
    if (closing) kill(p, 'SIGKILL')
    return { p, reader }
  }

  // ---- files ----

  const user = userInfo()
  const typeOf = (s: Stats) => (s.isSymbolicLink() ? FileType.SYMLINK : s.isDirectory() ? FileType.DIRECTORY : s.isFile() ? FileType.FILE : FileType.UNSPECIFIED)
  async function entry(path: string) {
    const s = await lstat(path)
    const mode = s.mode & 0o7777
    return {
      name: basename(path),
      type: typeOf(s),
      path,
      size: BigInt(s.size),
      mode,
      permissions: `${s.isDirectory() ? 'd' : s.isSymbolicLink() ? 'L' : '-'}${[6, 3, 0].map((n) => ((mode >> n) & 4 ? 'r' : '-') + ((mode >> n) & 2 ? 'w' : '-') + ((mode >> n) & 1 ? 'x' : '-')).join('')}`,
      owner: s.uid === user.uid ? user.username : String(s.uid),
      group: String(s.gid),
      modifiedTime: { seconds: BigInt(Math.floor(s.mtimeMs / 1000)), nanos: Math.floor((s.mtimeMs % 1000) * 1e6) },
      ...(s.isSymbolicLink() ? { symlinkTarget: await readlink(path) } : {}),
    }
  }
  async function list(path: string, depth: number): Promise<Awaited<ReturnType<typeof entry>>[]> {
    const out: Awaited<ReturnType<typeof entry>>[] = []
    for (const name of (await readdir(path)).sort()) {
      // One that went away in between is left out.
      const e = await entry(join(path, name)).catch(() => undefined)
      if (!e) continue
      out.push(e)
      if (depth > 1 && e.type === FileType.DIRECTORY) out.push(...(await list(e.path, depth - 1).catch(() => [])))
    }
    return out
  }

  const rpc = connectNodeAdapter({
    routes(router) {
      router.service(Process, {
        list: () => ({ processes: [...procs.values()].map((p) => ({ config: p.config, pid: p.pid, ...(p.tag !== undefined ? { tag: p.tag } : {}) })) }),
        async *start(req, ctx) {
          if (req.pty) throw new ConnectError('terminals are not available on this computer', Code.Unimplemented)
          if (!req.process?.cmd) throw new ConnectError('a command is required', Code.InvalidArgument)
          const { cmd, args, envs, cwd } = req.process
          const { p, reader } = await begin({ cmd, args, envs, ...(cwd ? { cwd } : {}) }, req.tag, req.stdin !== false)
          // As in envd: a caller who leaves does not end the program, the time limit it asked for does.
          const limit = ctx.timeoutMs()
          if (limit !== undefined) {
            const timer = setTimeout(() => kill(p, 'SIGKILL'), Math.max(0, limit))
            p.child.once('close', () => clearTimeout(timer))
          }
          yield* events(p, reader, ctx.signal)
        },
        async *connect(req, ctx) {
          const p = find(req.process?.selector)
          const reader = new Reader()
          p.readers.add(reader)
          yield* events(p, reader, ctx.signal)
        },
        async sendInput(req) {
          await write(find(req.process?.selector), inputOf(req.input))
          return {}
        },
        async streamInput(messages) {
          let p: Proc | undefined
          for await (const { event } of messages) {
            if (event.case === 'start') p = find(event.value.process?.selector)
            else if (event.case === 'data') {
              if (!p) throw new ConnectError('the process must be named first', Code.InvalidArgument)
              await write(p, inputOf(event.value.input))
            }
          }
          return {}
        },
        closeStdin(req) {
          find(req.process?.selector).child.stdin?.end()
          return {}
        },
        sendSignal(req) {
          const signal = req.signal === Signal.SIGKILL ? 'SIGKILL' : req.signal === Signal.SIGTERM ? 'SIGTERM' : undefined
          if (!signal) throw new ConnectError('unknown signal', Code.InvalidArgument)
          kill(find(req.process?.selector), signal)
          return {}
        },
      })
      router.service(Filesystem, {
        stat: (req) => answering(async () => ({ entry: await entry(pathOf(req.path)) })),
        makeDir: (req) => answering(async () => {
          const path = pathOf(req.path)
          if (await lstat(path).catch(() => undefined)) throw new ConnectError(`${path} already exists`, Code.AlreadyExists)
          await mkdir(path, { recursive: true })
          return { entry: await entry(path) }
        }),
        move: (req) => answering(async () => {
          const to = pathOf(req.destination)
          await mkdir(dirname(to), { recursive: true })
          await rename(pathOf(req.source), to)
          return { entry: await entry(to) }
        }),
        listDir: (req) => answering(async () => ({ entries: await list(pathOf(req.path), Math.max(1, req.depth)) })),
        remove: (req) => answering(async () => {
          await rm(pathOf(req.path), { recursive: true, force: true })
          return {}
        }),
      })
    },
  })

  // ---- the plain routes ----

  const expected = Buffer.from(opts.token)
  const allowed = (req: http.IncomingMessage) => {
    const got = Buffer.from(String(req.headers['x-access-token'] ?? ''))
    return got.length === expected.length && timingSafeEqual(got, expected)
  }
  const json = (res: http.ServerResponse, status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))

  async function plain(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    if (url.pathname === '/init' && req.method === 'POST') {
      const body = (await new Response(Readable.toWeb(req) as ReadableStream).json()) as { defaultWorkdir?: string; envVars?: Record<string, string> }
      if (body.defaultWorkdir) workdir = body.defaultWorkdir
      envVars = { ...envVars, ...body.envVars }
      res.writeHead(204).end()
      return
    }
    if (url.pathname !== '/files') return void json(res, 404, { message: 'not found' })
    const path = pathOf(url.searchParams.get('path') ?? '')
    if (req.method === 'GET') {
      const file = await open(path, 'r')
      try {
        const s = await file.stat()
        if (!s.isFile()) return void json(res, 400, { message: `${path} is not a file` })
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        await pipeline(file.createReadStream({ autoClose: false }), res)
      } finally {
        await file.close()
      }
      return
    }
    if (req.method === 'POST') {
      const type = req.headers['content-type'] ?? ''
      const file = (await new Response(Readable.toWeb(req) as ReadableStream, { headers: { 'content-type': type } }).formData()).get('file')
      if (!(file instanceof Blob)) return void json(res, 400, { message: 'a file is required' })
      await mkdir(dirname(path), { recursive: true })
      await pipeline(Readable.fromWeb(file.stream() as import('node:stream/web').ReadableStream), createWriteStream(path))
      return void json(res, 200, [{ name: basename(path), path, type: 'file' }])
    }
    json(res, 405, { message: 'method not allowed' })
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname === '/health') return void res.writeHead(204).end()
    if (!allowed(req)) return void json(res, 401, { code: 'unauthenticated', message: 'access token validation failed' })
    if (/^\/(process\.Process|filesystem\.Filesystem)\//.test(url.pathname)) return void rpc(req, res)
    plain(req, res, url).catch((e: unknown) => {
      if (res.headersSent) return void res.destroy()
      const p = problem(e)
      json(res, p.code === Code.NotFound ? 404 : p.code === Code.PermissionDenied ? 403 : p.code === Code.InvalidArgument ? 400 : 500, { message: p.rawMessage })
    })
  })
  // A program may run for days without a word.
  server.requestTimeout = 0
  await new Promise<void>((done, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', done)
  })

  return {
    baseUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    async close() {
      closing = true
      prune()
      const groups = [...procs.keys(), ...left]
      for (const [signal, tries] of [['SIGTERM', 30], ['SIGKILL', 20]] as const) {
        for (const pid of groups) signalGroup(pid, signal)
        for (let i = 0; i < tries && groups.some((pid) => signalGroup(pid, 0)); i++) await new Promise((r) => setTimeout(r, 100))
      }
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
    },
  }
}
