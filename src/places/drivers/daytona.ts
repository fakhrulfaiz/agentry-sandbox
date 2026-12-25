/**
 * Daytona's hosted sandboxes, through Daytona's REST API. Daytona does not run envd, so the driver puts it in through
 * the sandbox's toolbox, starts it as root, and reaches it at the sandbox's own preview address.
 *
 * - The preview token opens every port of the sandbox, Daytona's own included, so it is kept like a credential
 *   (`secret.` in the handle) and never leaves the service. A new one comes with every start.
 * - Memory is lost when Daytona stops a sandbox, files are kept: `start` starts envd again.
 * - Daytona itself stops a sandbox that was not used for `idle_minutes`, so one is not paid for when this service is
 *   off. While it runs, `maintain` tells Daytona that the sandbox is in use.
 *
 * Config `{ snapshot?, image?, target?, api_url?, disk_gb?, idle_minutes? }`, secrets `{ api_key }`.
 */
import type { SandboxConfig } from '../../config.ts'
import { loadEnvdBinary } from '../../backends/envd-binary.ts'
import { networkModeOf } from '../../backends/network-mode.ts'
import { fileOfImage, hostedDshRuntime } from '../../backends/registry-files.ts'
import { createEnvdClient } from '../../envd/client.ts'
import { connectThroughEnvd } from '../../envd/port.ts'
import { sq } from '../../envd/run.ts'
import { envdToken } from '../../envd/token.ts'
import type { TemplateSpec } from '../../store/types.ts'
import { TransientPlaceError, type Driver, type Handle } from '../driver.ts'
import { createEnsureImage } from '../images.ts'
import type { DriverFactory } from '../registry.ts'
import { dockerClient } from './docker.ts'
import { urlField } from './e2b.ts'

export interface DaytonaPlace {
  apiKey: string
  apiUrl: string
  /** A Daytona snapshot to start from; else `image`. */
  snapshot?: string
  image: string
  target?: string
  diskGb?: number
  idleMinutes: number
}

export interface DaytonaDeps {
  fetch?: typeof fetch
  /** The envd binary for amd64 (default: out of the envd image, through the local Docker). */
  envdBinary?: () => Promise<Buffer>
  pollMs?: number
}

const TOKEN = 'secret.previewToken'
const ENVD_PORT = 49_983
const ENVD = '/opt/agentry/envd'
const UPLOAD = '/tmp/.agentry-envd'
const ID_KEY = 'agentry.sandbox.id'
const OWNER_KEY = 'agentry.sandbox.owner'
const API_TIMEOUT_MS = 30_000
const UPLOAD_TIMEOUT_MS = 180_000
/** The first sandbox from an image waits until Daytona has fetched it. */
const START_TIMEOUT_MS = 15 * 60_000
const STATUS_TTL_MS = 15_000
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface Remote {
  id: string
  state?: string
  errorReason?: string | null
  labels?: Record<string, string>
  toolboxProxyUrl?: string
}
const GONE = new Set(['destroyed', 'destroying'])
const BROKEN = new Set(['error', 'build_failed'])

export function createDaytonaDriver(config: SandboxConfig, place: DaytonaPlace, deps: DaytonaDeps = {}): Driver {
  const doFetch = deps.fetch ?? fetch
  const api = place.apiUrl.replace(/\/+$/u, '')
  const pollMs = deps.pollMs ?? 1_000
  const envdBinary = deps.envdBinary ?? (() => {
    const docker = dockerClient(config, undefined)
    // Without Docker here it comes from the registry.
    return loadEnvdBinary(docker, config.envdImage, createEnsureImage(docker), 'linux/amd64').catch(() => fileOfImage(config.envdImage, 'envd'))
  })
  /** Sandboxes last seen started, by Daytona id, until when: every relayed request asks. */
  const startedUntil = new Map<string, number>()
  const scrub = (text: string) => text.split(place.apiKey).join('***')

  async function request(method: string, url: string, opts: { json?: unknown; bytes?: Buffer; timeoutMs?: number } = {}): Promise<Response> {
    const timeout = opts.timeoutMs ?? API_TIMEOUT_MS
    try {
      return await doFetch(url, {
        method,
        // The key goes to no other address, whatever answers.
        redirect: 'error',
        headers: { authorization: `Bearer ${place.apiKey}`, ...(opts.json !== undefined ? { 'content-type': 'application/json' } : opts.bytes ? { 'content-type': 'application/octet-stream' } : {}) },
        ...(opts.json !== undefined ? { body: JSON.stringify(opts.json) } : opts.bytes ? { body: new Uint8Array(opts.bytes) } : {}),
        signal: AbortSignal.timeout(timeout),
      })
    } catch (e) {
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new TransientPlaceError(`Daytona did not answer within ${String(timeout / 1000)} s`)
      throw new TransientPlaceError(scrub(`Daytona could not be reached: ${e instanceof Error ? e.message : String(e)}`))
    }
  }

  async function fail(res: Response, what: string): Promise<never> {
    if (res.status === 429) throw new TransientPlaceError(`Daytona rate limit; retry after ${res.headers.get('retry-after') ?? 'a few'} s`)
    if (res.status === 401) throw new Error('Daytona refused the API key')
    const body = (await res.json().catch(() => ({}))) as { message?: unknown }
    const said = Array.isArray(body.message) ? body.message.join(', ') : typeof body.message === 'string' ? body.message : ''
    const detail = said ? `: ${scrub(said).slice(0, 300)}` : ''
    if (res.status >= 500) throw new TransientPlaceError(`Daytona is unavailable right now (HTTP ${String(res.status)}) while ${what}; try again shortly`)
    throw new Error(`Daytona: ${what} failed (HTTP ${String(res.status)})${detail}`)
  }
  async function ask<T>(method: string, path: string, what: string, json?: unknown): Promise<T> {
    const res = await request(method, `${api}${path}`, json === undefined ? {} : { json })
    if (!res.ok) await fail(res, what)
    return (await res.json().catch(() => ({}))) as T
  }

  const idOf = (handle: Handle): string => {
    const id = handle.daytonaId
    if (!id || !/^[A-Za-z0-9_-]{1,128}$/u.test(id)) throw new Error('this sandbox has no Daytona sandbox recorded')
    return id
  }
  /** An address that Daytona named: the API key or a token of the sandbox goes there. */
  const trusted = (raw: unknown, what: string): string => {
    if (typeof raw !== 'string' || !raw) throw new Error(`Daytona did not say the ${what} address`)
    return urlField(raw, `the ${what} address`, raw).replace(/\/+$/u, '')
  }

  async function read(id: string): Promise<Remote | undefined> {
    const res = await request('GET', `${api}/sandbox/${id}`)
    if (res.status === 404) return undefined
    if (!res.ok) await fail(res, 'reading the sandbox')
    const r = (await res.json()) as Remote
    return GONE.has(r.state ?? '') ? undefined : r
  }

  async function waitFor(id: string, state: string): Promise<Remote> {
    const until = Date.now() + START_TIMEOUT_MS
    for (;;) {
      const r = await read(id)
      if (!r) throw new Error('the sandbox no longer exists on Daytona')
      if (r.state === state) return r
      if (BROKEN.has(r.state ?? '')) throw new Error(scrub(`Daytona could not run it: ${r.errorReason || r.state!}`).slice(0, 400))
      if (Date.now() >= until) throw new Error(`the sandbox is still '${r.state ?? 'unknown'}' on Daytona after ${String(START_TIMEOUT_MS / 60_000)} minutes`)
      await sleep(pollMs)
    }
  }

  /** Puts envd in when it is not there yet, starts it, and learns where it answers. */
  async function launch(r: Remote): Promise<Handle> {
    const base = r.toolboxProxyUrl ?? (await ask<{ url?: string }>('GET', `/sandbox/${r.id}/toolbox-proxy-url`, 'finding the toolbox')).url
    const toolbox = `${trusted(base, 'toolbox')}/${r.id}`
    const run = async (script: string, what: string) => {
      const res = await request('POST', `${toolbox}/process/execute`, { json: { command: `sh -c ${sq(script)}`, timeout: 60 }, timeoutMs: 90_000 })
      if (!res.ok) await fail(res, what)
      const out = (await res.json()) as { exitCode?: number; result?: string }
      return { code: out.exitCode ?? 0, text: out.result ?? '' }
    }
    const root = 'if [ "$(id -u)" = 0 ]; then S=; else S="sudo -n"; fi; '
    if ((await run(`test -x ${ENVD}`, 'looking for envd')).code !== 0) {
      const up = await request('POST', `${toolbox}/files/upload-v2?${new URLSearchParams({ path: UPLOAD }).toString()}`, { bytes: await envdBinary(), timeoutMs: UPLOAD_TIMEOUT_MS })
      if (!up.ok) await fail(up, 'uploading envd')
      const put = await run(`${root}$S mkdir -p /opt/agentry && $S cp ${UPLOAD} ${ENVD}.new && $S chown 0:0 ${ENVD}.new && $S chmod 755 ${ENVD}.new && $S mv ${ENVD}.new ${ENVD} && rm -f ${UPLOAD}`, 'installing envd')
      if (put.code !== 0) throw new Error(`envd could not be installed on Daytona; the image must run as root or have sudo without a password (${put.text.trim().slice(-200)})`)
    }
    const begun = await run(`${root}$S sh -c ${sq(`nohup setsid ${ENVD} --isnotfc --no-cgroups --port ${String(ENVD_PORT)} </dev/null >/dev/null 2>&1 &`)}`, 'starting envd')
    if (begun.code !== 0) throw new Error(`envd could not be started on Daytona (${begun.text.trim().slice(-200)})`)
    const { url, token } = await ask<{ url?: string; token?: string }>('GET', `/sandbox/${r.id}/ports/${String(ENVD_PORT)}/preview-url`, 'finding its address')
    if (!token) throw new Error('Daytona did not return a preview token')
    const handle = { daytonaId: r.id, sandboxId: r.labels?.[ID_KEY] ?? '', url: trusted(url, 'preview'), [TOKEN]: token }
    await ready(handle)
    startedUntil.set(r.id, Date.now() + STATUS_TTL_MS)
    return handle
  }

  const headersOf = (handle: Handle): Record<string, string> => {
    if (!handle[TOKEN]) throw new Error('this sandbox has no preview token recorded')
    return { 'x-daytona-preview-token': handle[TOKEN], 'x-daytona-skip-preview-warning': 'true' }
  }

  async function ready(handle: Handle): Promise<void> {
    const until = Date.now() + config.startTimeoutMs
    let last = 'no answer'
    for (;;) {
      try {
        // 204 is envd's own answer; anything else comes from the proxy before it.
        const res = await doFetch(`${handle.url!}/health`, { headers: headersOf(handle), redirect: 'error', signal: AbortSignal.timeout(5_000) })
        if (res.status === 204) return
        last = `HTTP ${String(res.status)}`
      } catch (e) {
        last = e instanceof Error ? e.message : String(e)
      }
      if (Date.now() >= until) throw new Error(`envd did not answer on Daytona (${last.split(handle[TOKEN]!).join('***')})`)
      await sleep(250)
    }
  }

  async function remove(id: string): Promise<void> {
    startedUntil.delete(id)
    const res = await request('DELETE', `${api}/sandbox/${id}`)
    if (!res.ok && res.status !== 404) await fail(res, 'deleting the sandbox')
  }

  async function listOurs(labels: Record<string, string> = {}): Promise<Remote[]> {
    const out: Remote[] = []
    let cursor = ''
    do {
      const q = new URLSearchParams({ limit: '100', ...(Object.keys(labels).length > 0 ? { labels: JSON.stringify(labels) } : {}), ...(cursor ? { cursor } : {}) })
      const page = await ask<{ items?: Remote[]; nextCursor?: string | null }>('GET', `/sandbox?${q.toString()}`, 'listing sandboxes')
      out.push(...(page.items ?? []).filter((r) => r.labels?.[ID_KEY] && !GONE.has(r.state ?? '')))
      cursor = page.nextCursor ?? ''
    } while (cursor)
    return out
  }

  function resourcesOf(spec: TemplateSpec, fromSnapshot: boolean) {
    if (fromSnapshot) {
      if (spec.resources) throw new Error('on Daytona the size comes with the snapshot; name an image instead to choose CPUs and memory')
      return {}
    }
    const { cpus, memoryMb } = spec.resources ?? {}
    return { ...(cpus !== undefined ? { cpu: Math.ceil(cpus) } : {}), ...(memoryMb !== undefined ? { memory: Math.ceil(memoryMb / 1024) } : {}), ...(place.diskGb !== undefined ? { disk: place.diskGb } : {}) }
  }

  return {
    kind: 'daytona',
    dshRuntime: () => hostedDshRuntime(config.dshRuntimeImage),
    capabilities: {
      persistent: true,
      reset: true,
      keepFilesOnReset: false,
      isolated: true,
      runsIn: null,
      network: true,
      networkModes: ['open', 'off'],
      isolation: ['standard'],
      resources: true,
      gpu: false,
      envdBuiltIn: false,
      runsAsRoot: true,
      templateFields: ['image', 'packages', 'setupCommands', 'env', 'network', 'files', 'resources'],
    },

    async probe() {
      try {
        const res = await request('GET', `${api}/sandbox?limit=1`)
        if (res.ok) return { ok: true, version: 'Daytona' }
        if (res.status === 401) return { ok: false, reason: 'Daytona refused the API key' }
        if (res.status === 403) return { ok: false, reason: 'this Daytona API key may not use sandboxes' }
        return { ok: false, reason: `Daytona answered HTTP ${String(res.status)}` }
      } catch (e) {
        return { ok: false, reason: e instanceof Error ? e.message : String(e) }
      }
    },

    async create(id, owner, spec, ctx) {
      const snapshot = spec.image === undefined ? place.snapshot : undefined
      const image = spec.image ?? place.image
      if (/\s/u.test(image)) throw new Error('the image name is not valid')
      const size = resourcesOf(spec, snapshot !== undefined)
      if (!snapshot) ctx.progress?.({ stage: 'pulling_image' })
      const made = await ask<Remote>('POST', '/sandbox', 'creating the sandbox', {
        name: id,
        ...(snapshot !== undefined ? { snapshot } : { buildInfo: { dockerfileContent: `FROM ${image}\nUSER root\n` }, user: 'root' }),
        ...(place.target !== undefined ? { target: place.target } : {}),
        ...size,
        labels: { [ID_KEY]: id, [OWNER_KEY]: owner },
        public: false,
        autoStopInterval: place.idleMinutes,
        networkBlockAll: networkModeOf(spec) === 'off',
      })
      if (typeof made.id !== 'string' || !made.id) throw new Error('Daytona answered a create without a sandbox id')
      try {
        const up = await waitFor(made.id, 'started')
        ctx.progress?.({ stage: 'starting' })
        return await launch(up)
      } catch (e) {
        await remove(made.id).catch(() => {})
        throw e
      }
    },

    async start(_id, handle) {
      const id = idOf(handle)
      const now = await read(id)
      if (!now) throw new Error('the sandbox no longer exists on Daytona')
      if (now.state === 'stopping') await waitFor(id, 'stopped')
      if (now.state !== 'started' && now.state !== 'starting') await ask('POST', `/sandbox/${id}/start`, 'starting the sandbox')
      return { ...handle, ...(await launch(await waitFor(id, 'started'))) }
    },

    async stop(handle) {
      const id = idOf(handle)
      startedUntil.delete(id)
      const now = await read(id)
      if (!now || !['started', 'starting'].includes(now.state ?? '')) return
      await ask('POST', `/sandbox/${id}/stop`, 'stopping the sandbox')
      await waitFor(id, 'stopped')
    },

    async destroy(id, handle) {
      if (handle.daytonaId) return remove(idOf(handle))
      // A create that failed half-way left no handle: find the sandbox by its label.
      for (const r of await listOurs({ [ID_KEY]: id })) if (r.labels?.[ID_KEY] === id) await remove(r.id)
    },

    async status(handle) {
      if (!handle.daytonaId) return 'missing'
      const id = idOf(handle)
      if ((startedUntil.get(id) ?? 0) > Date.now()) return 'running'
      const r = await read(id)
      if (!r) return 'missing'
      if (r.state !== 'started') {
        startedUntil.delete(id)
        return 'stopped'
      }
      startedUntil.set(id, Date.now() + STATUS_TTL_MS)
      return 'running'
    },

    async envdEndpoint(handle) {
      idOf(handle)
      return { baseUrl: trusted(handle.url, 'preview'), headers: headersOf(handle) }
    },

    async portConnect(handle, port) {
      idOf(handle)
      // envd's own token is of this service, made from the id that the sandbox has here.
      return connectThroughEnvd(createEnvdClient({ baseUrl: trusted(handle.url, 'preview'), accessToken: envdToken(config.secret, handle.sandboxId ?? ''), headers: headersOf(handle) }), 'agent', port)
    },

    async listManaged() {
      return (await listOurs()).map((r) => ({ id: r.labels![ID_KEY]!, owner: r.labels![OWNER_KEY] ?? '', handle: { daytonaId: r.id } }))
    },

    async maintain(_id, handle, spec) {
      const id = idOf(handle)
      const r = await read(id)
      if (r?.state !== 'started') {
        startedUntil.delete(id)
        return
      }
      await ask('POST', `/sandbox/${id}/last-activity`, 'keeping the sandbox awake', {})
      const block = networkModeOf(spec) === 'off'
      if ((r as { networkBlockAll?: boolean }).networkBlockAll !== block) await ask('POST', `/sandbox/${id}/network-settings`, 'changing the network', { networkBlockAll: block })
    },
  }
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,254}$/u
const text = (v: unknown, field: string): string | undefined => {
  if (v === undefined || v === '') return undefined
  if (typeof v !== 'string' || !NAME.test(v)) throw new Error(`${field} is not valid`)
  return v
}
const whole = (v: unknown, field: string, min: number, max: number): number | undefined => {
  if (v === undefined || v === '') return undefined
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Error(`${field} must be a whole number between ${String(min)} and ${String(max)}`)
  return v
}

/** Registry factory for kind `daytona`. */
export function daytonaFactory(config: SandboxConfig, deps: DaytonaDeps = {}): DriverFactory {
  return ({ config: c }, secrets) => {
    if (!secrets.api_key) throw new Error('api_key is required')
    const snapshot = text(c.snapshot, 'snapshot')
    const target = text(c.target, 'target')
    const diskGb = whole(c.disk_gb, 'disk_gb', 1, 1_000)
    return createDaytonaDriver(config, {
      apiKey: secrets.api_key,
      apiUrl: urlField(c.api_url, 'api_url', 'https://app.daytona.io/api'),
      image: text(c.image, 'image') ?? config.defaultImage,
      idleMinutes: whole(c.idle_minutes, 'idle_minutes', 5, 1_440) ?? 60,
      ...(snapshot !== undefined ? { snapshot } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(diskGb !== undefined ? { diskGb } : {}),
    }, deps)
  }
}
