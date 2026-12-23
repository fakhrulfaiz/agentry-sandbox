/**
 * Docker Sandboxes, through Docker's Sandboxes API (`/v0`, which Docker calls experimental): each sandbox is a small
 * virtual machine, in Docker's cloud or on this computer.
 *
 * - `cloud`: `https://public-api.docker.com`, signed in with a Docker user name and access token.
 * - `local`: the daemon of the `sbx` program on this computer, over its socket. With an access token the service signs
 *   `sbx` in itself; without one it uses the sign-in that `sbx` has.
 *
 * envd is put in and reached through processes that the API starts, never through a published port: those are public.
 * Stopping keeps files; what was running is started again.
 *
 * Config `{ mode, docker_username?, kit?, timeout_minutes? }`, secrets `{ docker_pat }`.
 */
import { spawn } from 'node:child_process'
import type { Duplex } from 'node:stream'
import { loadEnvdBinary } from '../../backends/envd-binary.ts'
import type { SandboxConfig } from '../../config.ts'
import { TransientPlaceError, type Driver, type Handle } from '../driver.ts'
import { ENVD_PORT, envdAnswers, startEnvd } from '../envd-setup.ts'
import { createEnsureImage } from '../images.ts'
import type { DriverFactory } from '../registry.ts'
import { jsonOf, openSocket, scrub, send, type Target } from '../rest.ts'
import { createReaches, listenFor, socketStream } from '../tunnel.ts'
import { dockerClient } from './docker.ts'

const API = 'https://public-api.docker.com'
const HUB = 'https://hub.docker.com'
const PREFIX = 'agentry-'
const START_TIMEOUT_MS = 10 * 60_000
const STATUS_TTL_MS = 15_000
const LOCAL_OFF = 'the API of Docker Sandboxes is off on this computer; turn it on once with: sbx settings set platform.allowExperimentalFeatures true && sbx settings set feature.runtime-backend true && sbx daemon restart'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export type Runner = (args: string[], stdin?: string) => Promise<{ code: number; text: string }>

const sbx: Runner = (args, stdin) => new Promise((resolve) => {
  const child = spawn('sbx', args, { stdio: ['pipe', 'pipe', 'pipe'] })
  let text = ''
  child.stdout.on('data', (d: Buffer) => { text += d.toString() })
  child.stderr.on('data', (d: Buffer) => { text += d.toString() })
  child.stdin.on('error', () => {})
  child.stdin.end(stdin ?? '')
  const limit = setTimeout(() => child.kill('SIGKILL'), 30_000)
  child.on('error', () => { clearTimeout(limit); resolve({ code: 127, text: '' }) })
  child.on('close', (code) => { clearTimeout(limit); resolve({ code: code ?? 1, text }) })
})

export interface DockerSbxPlace {
  mode: 'cloud' | 'local'
  username?: string
  pat?: string
  /** What is in the sandbox: a kit of Docker's (default: theirs). */
  kit?: string
  timeoutMinutes: number
}

export interface DockerSbxDeps {
  apiUrl?: string
  hubUrl?: string
  run?: Runner
  envdBinary?: () => Promise<Buffer>
  pollMs?: number
}

interface Box { id: string; display_name?: string; status: string; labels?: Record<string, string>; failure?: { message?: string } }

export function createDockerSbxDriver(config: SandboxConfig, place: DockerSbxPlace, deps: DockerSbxDeps = {}): Driver {
  const cloud = place.mode === 'cloud'
  const run = deps.run ?? sbx
  const pollMs = deps.pollMs ?? 1_000
  const secrets = [place.pat ?? '']
  const hub: Target = { name: 'Docker', url: deps.hubUrl ?? HUB, secrets }
  const envdBinary = deps.envdBinary ?? (() => {
    const docker = dockerClient(config, undefined)
    return loadEnvdBinary(docker, config.envdImage, createEnsureImage(docker), 'linux/amd64')
  })

  let signedIn: { token: string; until: number } | undefined
  let signing: Promise<string> | undefined
  /** Docker gives a token for some minutes in exchange for the access token. */
  function bearer(): Promise<string> {
    if (signedIn && signedIn.until > Date.now()) return Promise.resolve(signedIn.token)
    signing ??= (async () => {
      const a = await send(hub, 'POST', '/v2/auth/token', { json: { identifier: place.username, secret: place.pat } })
      const token = jsonOf(a).access_token
      if (a.status === 401 || a.status === 403) throw new Error('Docker refused the user name or the access token')
      if (a.status === 429 || a.status >= 500) throw new TransientPlaceError(`Docker is busy (HTTP ${String(a.status)}); try again shortly`)
      if (a.status !== 200 || typeof token !== 'string') throw new Error(`Docker did not sign in (HTTP ${String(a.status)})`)
      let ends = Date.now() + 5 * 60_000
      try {
        const { exp } = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { exp?: number }
        if (exp) ends = exp * 1000 - 60_000
      } catch { /* Not a token that says when it ends. */ }
      signedIn = { token, until: ends }
      return token
    })().finally(() => { signing = undefined })
    return signing
  }

  let socket: Promise<string> | undefined
  /** Where the daemon on this computer listens; signs it in first when there is an access token. */
  function localSocket(): Promise<string> {
    socket ??= (async () => {
      if (place.pat) {
        const r = await run(['login', '--username', place.username!, '--password-stdin'], `${place.pat}\n`)
        if (r.code === 127) throw new Error('Docker Sandboxes (sbx) is not installed on this computer; use Docker\'s cloud, or install it: https://docs.docker.com/sandboxes-cli/install/')
        if (r.code !== 0) throw new Error(`Docker did not sign in: ${scrub(hub, r.text).trim().slice(-200)}`)
      }
      const r = await run(['daemon', 'status', '--json'])
      if (r.code === 127) throw new Error('Docker Sandboxes (sbx) is not installed on this computer; use Docker\'s cloud, or install it: https://docs.docker.com/sandboxes-cli/install/')
      try {
        const found = (JSON.parse(r.text) as { socket?: unknown }).socket
        if (typeof found === 'string' && found) return found
      } catch { /* Told below. */ }
      throw new Error('the daemon of Docker Sandboxes is not running on this computer; start it with: sbx daemon start')
    })()
    socket.catch(() => { socket = undefined })
    return socket
  }

  const target = async (): Promise<{ to: Target; headers: Record<string, string> }> => cloud
    ? { to: { name: 'Docker Sandboxes', url: deps.apiUrl ?? API, secrets }, headers: { authorization: `Bearer ${await bearer()}` } }
    : { to: { name: 'Docker Sandboxes', url: 'http://localhost', socketPath: await localSocket(), secrets }, headers: {} }

  /** Undefined when it is not there. */
  async function ask<T>(method: string, path: string, what: string, json?: unknown, timeoutMs?: number): Promise<T | undefined> {
    for (let again = false; ; again = true) {
      const { to, headers } = await target()
      const a = await send(to, method, `/v0${path}`, { headers, ...(json === undefined ? {} : { json }), ...(timeoutMs ? { timeoutMs } : {}) }).catch((e: unknown) => { socket = undefined; throw e })
      if (a.status < 300) return jsonOf(a) as T
      if (a.status === 401 && cloud && !again) {
        signedIn = undefined
        continue
      }
      const { code, message = '' } = (jsonOf(a).error ?? {}) as { code?: string; message?: string }
      if (a.status === 404 && code !== undefined) return undefined
      if (a.status === 404 && !cloud) throw new Error(LOCAL_OFF)
      if (a.status === 401) throw new Error(cloud ? 'Docker refused the sign-in' : 'Docker Sandboxes is not signed in on this computer; add your Docker user name and an access token to this place')
      if (a.status === 403) throw new Error('this Docker account or access token may not use Cloud Sandboxes; the token needs "Allow Cloud Sandboxes access"')
      if (a.status === 429 || a.status >= 502) throw new TransientPlaceError(`Docker Sandboxes is busy (HTTP ${String(a.status)}); try again${a.headers['retry-after'] ? ` in ${a.headers['retry-after']} s` : ' shortly'}`)
      throw new Error(scrub(to, `Docker Sandboxes: ${what} failed (HTTP ${String(a.status)})${message ? `: ${message.slice(0, 300)}` : ''}`))
    }
  }

  const idOf = (handle: Handle): string => {
    if (!handle.box || !/^[\w.-]{1,128}$/u.test(handle.box)) throw new Error('this sandbox has none at Docker recorded')
    return handle.box
  }

  async function waitFor(box: string, status: string): Promise<void> {
    const until = Date.now() + START_TIMEOUT_MS
    for (;;) {
      const b = await ask<Box>('GET', `/sandboxes/${box}`, 'reading the sandbox')
      if (!b) throw new Error('the sandbox no longer exists at Docker')
      if (b.status === status) return
      if (b.status === 'failed') throw new Error(`Docker could not run it: ${(b.failure?.message ?? 'no reason given').slice(0, 300)}`)
      if (Date.now() > until) throw new Error(`the sandbox is still '${b.status}' at Docker after 10 minutes`)
      await sleep(pollMs)
    }
  }

  /** A program there, with its input and output as a stream; `onEnd` gets its exit code. */
  async function start(box: string, cmd: string[], onEnd: (code: number) => void = () => {}): Promise<Duplex> {
    const p = await ask<{ id: string }>('POST', `/sandboxes/${box}/processes`, 'starting a program', { cmd, user: 'root' })
    if (!p?.id) throw new Error('the sandbox no longer exists at Docker')
    const { to, headers } = await target()
    const ws = await openSocket(to, `/v0/sandboxes/${box}/processes/${encodeURIComponent(p.id)}/interact`, { headers, protocols: ['sandboxes.v1'] })
    ws.send(JSON.stringify({ attach: { process_id: p.id } }))
    const stream = socketStream(ws, {
      encode: (d) => JSON.stringify({ stdin: d.toString('base64') }),
      decode: (raw) => {
        const f = JSON.parse(raw.toString('utf8')) as { chunk?: { stream: string; data: string }; exited?: { exit_code: number }; code?: string; message?: string }
        if (f.code) throw new Error(f.message ?? f.code)
        if (f.exited) {
          onEnd(f.exited.exit_code)
          return 'end'
        }
        return f.chunk && f.chunk.stream !== 'stderr' ? Buffer.from(f.chunk.data, 'base64') : undefined
      },
    })
    // Its end does not end the program there: that one goes when what it copies is closed.
    stream.once('close', () => { void ask('POST', `/sandboxes/${box}/processes/${encodeURIComponent(p.id)}/signal`, 'ending a program', { signal: 'term' }).catch(() => {}) })
    return stream
  }

  async function shell(box: string, script: string, input?: Buffer): Promise<{ code: number; text: string }> {
    if (!input) {
      const r = await ask<{ exit_code: number; stdout: string; stderr: string }>('POST', `/sandboxes/${box}/exec`, 'running a command', { cmd: ['sh', '-c', script], user: 'root' }, 120_000)
      if (!r) throw new Error('the sandbox no longer exists at Docker')
      return { code: r.exit_code, text: Buffer.from(r.stdout, 'base64').toString() + Buffer.from(r.stderr, 'base64').toString() }
    }
    let code = -1
    const stream = await start(box, ['sh', '-c', `{ ${script}; } 2>&1`], (c) => { code = c })
    let text = ''
    const limit = setTimeout(() => stream.destroy(new Error('no answer within 3 minutes')), 180_000)
    try {
      await new Promise<void>((resolve, reject) => {
        stream.on('data', (d: Buffer) => { text += d.toString() })
        stream.on('end', resolve)
        stream.on('error', reject)
        stream.write(input)
      })
    } finally {
      clearTimeout(limit)
      stream.destroy()
    }
    return { code, text }
  }

  async function connect(box: string, port: number): Promise<Duplex> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('invalid port')
    return start(box, ['bash', '-c', `exec 3<>/dev/tcp/127.0.0.1/${String(port)} || exit 7; cat <&3 & r=$!; cat <&0 >&3 & w=$!; trap 'kill $r $w 2>/dev/null' TERM EXIT; wait $r`])
  }
  const reaches = createReaches((box) => listenFor(() => connect(box, ENVD_PORT)))

  async function launch(box: string): Promise<void> {
    if ((await shell(box, `command -v bash >/dev/null`)).code !== 0) throw new Error('the kit of this place has no bash, which is needed')
    // It survived a pause in the cloud, with its memory.
    if ((await shell(box, `bash -c 'exec 3<>/dev/tcp/127.0.0.1/${String(ENVD_PORT)}' 2>/dev/null`)).code !== 0) await startEnvd((script, input) => shell(box, script, input), envdBinary)
    await envdAnswers((await reaches.of(box)).baseUrl, config.startTimeoutMs)
    runningUntil.set(box, Date.now() + STATUS_TTL_MS)
  }

  const runningUntil = new Map<string, number>()
  const forget = (box: string) => {
    runningUntil.delete(box)
    reaches.drop(box)
  }
  async function remove(box: string): Promise<void> {
    forget(box)
    await ask('DELETE', `/sandboxes/${box}?force=true`, 'deleting the sandbox')
  }
  async function listOurs(): Promise<{ id: string; box: string }[]> {
    const out: { id: string; box: string }[] = []
    let cursor = ''
    do {
      const page = await ask<{ sandboxes?: Box[]; next_page_cursor?: string }>('GET', `/sandboxes${cursor ? `?page_cursor=${encodeURIComponent(cursor)}` : ''}`, 'listing sandboxes')
      for (const b of page?.sandboxes ?? []) if (b.display_name?.startsWith(PREFIX) && b.status !== 'deleting') out.push({ id: b.display_name.slice(PREFIX.length), box: b.id })
      cursor = page?.next_page_cursor ?? ''
    } while (cursor)
    return out
  }
  const seconds = place.timeoutMinutes * 60

  return {
    kind: 'docker-sbx',
    capabilities: { persistent: true, reset: true, keepFilesOnReset: false, isolated: true, runsIn: 'vm', network: true, networkModes: ['open'], isolation: ['standard'], resources: true, gpu: false, envdBuiltIn: false, runsAsRoot: true, templateFields: ['packages', 'setupCommands', 'env', 'files', 'resources'] },
    fieldHints: { image: 'Docker Sandboxes start from a kit, which an admin sets for the place' },

    async probe() {
      try {
        await ask('GET', '/sandboxes', 'listing sandboxes')
        return { ok: true, version: cloud ? 'Docker Cloud Sandboxes' : 'Docker Sandboxes on this computer' }
      } catch (e) {
        return { ok: false, reason: (e as Error).message }
      }
    },

    async create(id, owner, spec, ctx) {
      const { cpus, memoryMb } = spec.resources ?? {}
      ctx.progress?.({ stage: 'pulling_image' })
      const made = await ask<Box>('POST', '/sandboxes', 'making the sandbox', {
        display_name: `${PREFIX}${id}`,
        labels: { 'agentry.sandbox.id': id, 'agentry.sandbox.owner': owner.slice(0, 256) },
        ...(place.kit ? { kits: [{ ref: place.kit }] } : {}),
        ...(cpus !== undefined || memoryMb !== undefined ? { resources: { ...(cpus !== undefined ? { cpus: Math.ceil(cpus) } : {}), ...(memoryMb !== undefined ? { memory_mib: Math.ceil(memoryMb) } : {}) } } : {}),
        // Docker's own end for it, so one is not paid for when this service is off.
        ...(cloud ? { timeout_seconds: seconds, on_timeout: 'stop' } : {}),
      }, 120_000)
      if (!made?.id) throw new Error('Docker answered without a sandbox')
      try {
        await waitFor(made.id, 'running')
        ctx.progress?.({ stage: 'starting' })
        await launch(made.id)
        return { box: made.id }
      } catch (e) {
        await remove(made.id).catch(() => {})
        throw e
      }
    },

    async start(_id, handle) {
      const box = idOf(handle)
      reaches.drop(box)
      const b = await ask<Box>('GET', `/sandboxes/${box}`, 'reading the sandbox')
      if (!b) throw new Error('the sandbox no longer exists at Docker')
      if (b.status === 'stopping') await waitFor(box, 'stopped')
      if (b.status !== 'running' && b.status !== 'starting') await ask('POST', `/sandboxes/${box}/start`, 'starting the sandbox', {})
      await waitFor(box, 'running')
      if (cloud) await ask('POST', `/sandboxes/${box}/renew-timeout`, 'keeping the sandbox', { timeout_seconds: seconds })
      await launch(box)
      return handle
    },

    async stop(handle) {
      const box = idOf(handle)
      forget(box)
      const b = await ask<Box>('GET', `/sandboxes/${box}`, 'reading the sandbox')
      if (!b || b.status === 'stopped') return
      if (b.status !== 'stopping') await ask('POST', `/sandboxes/${box}/stop`, 'stopping the sandbox', {})
      await waitFor(box, 'stopped')
    },

    async destroy(id, handle) {
      if (handle.box) return remove(idOf(handle))
      // A create that was cut off left no record: find it by its name.
      for (const o of await listOurs()) if (o.id === id) await remove(o.box)
    },

    async status(handle) {
      if (!handle.box) return 'missing'
      const box = idOf(handle)
      if ((runningUntil.get(box) ?? 0) > Date.now()) return 'running'
      const b = await ask<Box>('GET', `/sandboxes/${box}`, 'reading the sandbox')
      if (!b || b.status === 'deleting') return 'missing'
      if (b.status !== 'running') return 'stopped'
      runningUntil.set(box, Date.now() + STATUS_TTL_MS)
      return 'running'
    },

    envdEndpoint: async (handle) => ({ baseUrl: (await reaches.of(idOf(handle))).baseUrl }),
    portConnect: (handle, port) => connect(idOf(handle), port),
    listManaged: async () => (await listOurs()).map(({ id, box }) => ({ id, owner: '', handle: { box } })),

    async maintain(_id, handle) {
      if (cloud) await ask('POST', `/sandboxes/${idOf(handle)}/renew-timeout`, 'keeping the sandbox', { timeout_seconds: seconds })
    },

    async close() {
      reaches.closeAll()
    },
  }
}

export function dockerSbxFactory(config: SandboxConfig, deps: DockerSbxDeps = {}): DriverFactory {
  return ({ config: c }, secrets) => {
    const mode = c.mode ?? 'local'
    if (mode !== 'local' && mode !== 'cloud') throw new Error("mode must be 'cloud' or 'local'")
    const text = (key: string) => (typeof c[key] === 'string' && c[key] !== '' ? (c[key] as string).trim() : undefined)
    const [username, kit, pat] = [text('docker_username'), text('kit'), secrets.docker_pat?.trim() || undefined]
    if (username !== undefined && !/^[A-Za-z0-9][\w.-]{0,63}$/u.test(username)) throw new Error('docker_username is not valid')
    if (kit !== undefined && !/^[\w./:@-]{1,300}$/u.test(kit)) throw new Error('kit is not valid')
    if (mode === 'cloud' && !(username && pat)) throw new Error('a Docker user name and access token are required')
    if (pat && !username) throw new Error('docker_username is required with an access token')
    const minutes = c.timeout_minutes === undefined ? 60 : Number(c.timeout_minutes)
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1_440) throw new Error('timeout_minutes must be a whole number from 5 to 1440')
    return createDockerSbxDriver(config, { mode, timeoutMinutes: minutes, ...(username ? { username } : {}), ...(pat ? { pat } : {}), ...(kit ? { kit } : {}) }, deps)
  }
}
