/**
 * The Agentry Sandbox client: REST calls for `/v1` and an envd client that
 * goes through the service's relay (the service adds each sandbox's token).
 * Imported by the Agentry API as `@agentry/sandbox/client`.
 */
import { createEnvdClient, type EnvdClient } from '../envd/client.ts'

export { createEnvdClient, type EnvdClient } from '../envd/client.ts'
export { runInEnvd, sq, type RunResult } from '../envd/run.ts'

export interface WireTemplate {
  image?: string
  packages?: string[]
  setup_commands?: string[]
  env?: Record<string, string>
  /** `open` (default), `sites` (only `allowed_sites`, through the egress proxy) or `off`. A boolean is still accepted (true is `open`, false is `off`); answers give a boolean for open and off. */
  network?: boolean | 'open' | 'sites' | 'off'
  /** For `sites`: `host`, `*.host` (subdomains), optional `:port` (default 80 and 443); at most 200. */
  allowed_sites?: string[]
  /** `strong` runs under gVisor (runsc), `vm` as a whole virtual machine (needs KVM); neither for templates with GPUs. */
  isolation?: 'standard' | 'strong' | 'vm'
  files?: { path: string; content: string }[]
  resources?: { cpus?: number; memory_mb?: number }
  place?: string
  gpus?: number | 'all'
}

/** Where a provisioning sandbox is in its setup; `step`, `steps` and `detail` come with `running_setup` only. */
export interface WireProgress {
  stage: 'starting_machine' | 'pulling_image' | 'making_disk' | 'starting' | 'preparing' | 'installing_packages' | 'copying_runtime' | 'writing_files' | 'running_setup' | 'finishing'
  step?: number
  steps?: number
  detail?: string
  updated_at: number
}

export interface WireSandbox {
  id: string
  object: 'sandbox'
  name: string
  backend: string
  /** Id of the place the sandbox runs on (same as `backend`). */
  place: string
  gpus: number | 'all'
  state: 'provisioning' | 'running' | 'stopped' | 'failed' | 'deleting'
  template_id: string | null
  image: string
  workspace_path: string
  /** What holds it: `vm` has a kernel of its own, `host` is not isolated at all. Null when only the provider knows. */
  runs_in: 'container' | 'gvisor' | 'vm' | 'host' | null
  /** Set when the sandbox was created with a profile key. */
  profile_key?: string
  template: WireTemplate
  error: string | null
  /** Only while `state` is `provisioning`. */
  progress?: WireProgress
  created_at: number
  started_at: number | null
  last_used_at: number | null
  /** The idle sweep neither freezes nor stops it. */
  keep_running: boolean
  /** Frozen while nobody uses it; any use wakes it. */
  asleep?: true
  /** Set while its computer does not answer; `state` is then only what was last known. */
  unreachable?: { place: string; reason: string; last_seen_at: number | null }
}

export interface WireNetworkLog {
  object: 'list'
  /** False for sandboxes that are not on "only these sites" (they reach the internet directly and nothing is logged). */
  logged: boolean
  data: ({ at: string; sandbox_id: string; host: string; port: number; allowed: boolean; bytes_in: number; bytes_out: number } | { host: string; count: number; last_at: string; allowed: boolean })[]
}

export interface WireCapabilities {
  persistent: boolean
  reset: boolean
  keepFilesOnReset: boolean
  isolated: boolean
  /** What a sandbox runs in here when its template does not say. */
  runs_in?: 'container' | 'gvisor' | 'vm' | 'host' | null
  network: boolean
  /** The network modes a template may use here, and the isolation levels (`strong` is listed only where gVisor is installed). */
  network_modes?: ('open' | 'sites' | 'off')[]
  isolation?: ('standard' | 'strong' | 'vm')[]
  resources: boolean
  gpu: boolean
  envdBuiltIn: boolean
  runsAsRoot: boolean
  templateFields: string[]
}

export type WireSnapshotLevel = 'workspace' | 'disk' | 'memory'

export interface WireSnapshot {
  id: string
  object: 'snapshot'
  /** Null for an uploaded snapshot. */
  sandbox_id: string | null
  /** `service` for a workspace tar kept on the service host, else the place that holds it. */
  place: string
  level: WireSnapshotLevel
  name: string
  state: 'saving' | 'ready' | 'failed'
  size_bytes: number | null
  error: string | null
  created_at: number
  expires_at: number | null
}

/** One enabled place, default first. */
export interface WireBackend {
  id: string
  name: string
  default: boolean
  gpus?: { count: number; models: string[] }
  kind: string
  available: boolean
  version?: string
  reason?: string
  /** The image sandboxes use when a template names none, and what it ships (when labelled). */
  default_image?: { name: string; runtimes?: Record<string, string>; python_packages?: string[]; tools?: string[] }
  capabilities: WireCapabilities
  /** The snapshot levels a sandbox here can have. */
  snapshots?: WireSnapshotLevel[]
}

/** Error codes the service answers with (others are possible). */
export type SandboxApiErrorCode = 'unauthorized' | 'owner_required' | 'invalid_request' | 'not_found' | 'sandbox_failed' | 'quota_exceeded' | 'place_unavailable' | 'place_disabled' | 'gpu_unavailable' | 'place_in_use' | 'place_host_key_changed' | 'snapshots_off' | 'snapshot_not_ready' | 'port_preview_unsupported' | 'port_unreachable' | 'unreachable' | (string & {})

/** A failed call: the service's `{ error: { code, message } }`, or `unreachable` when it did not answer. */
export class SandboxApiError extends Error {
  constructor(readonly status: number, readonly code: SandboxApiErrorCode, message: string) {
    super(message)
    this.name = 'SandboxApiError'
  }
}

export interface WireLimits {
  sandboxes: { used: number; max: number }
  running: { used: number; max: number }
  creates_last_hour: { used: number; max: number }
  max_cpus: number
  max_memory_mb: number
  /** Whether Agentry chats can run in a new sandbox: `missing` when their helper is switched off (absent from an older service). */
  chat_helper?: 'ready' | 'missing'
}

export interface WireComputer { id: string; name: string; connected: boolean; /** Whole screens the person shares, for them alone: no action reaches one. */ screens?: { id: string; title: string }[]; windows: { id: string; title: string; app: string; minimized: boolean; parent?: string; /** The program an agent asked for, which brought it. */ asked?: string }[]; /** Whether agents may ask for programs there; absent: too old for it. */ apps?: boolean; created_at: number }
/** `each`: the person is asked in each chat. `by`: the program that opens it, for one that is in no menu; it can be asked for while it is `open`. */
export interface WireComputerApp { name: string; app: string; each: boolean; by?: string; open?: boolean }
export interface WireActed { id: string; title: string; app: string; text?: string; note?: string; picture?: { data: string; mime_type: string; width: number; height: number } }

export interface SandboxApi {
  /** The owner's limits and what they use now. */
  limits(): Promise<WireLimits>
  backends(): Promise<WireBackend[]>
  list(): Promise<WireSandbox[]>
  get(id: string): Promise<WireSandbox>
  create(body: { name: string; template_id?: string; template?: WireTemplate; workspace_path?: string; profile_key?: string; place?: string; snapshot?: string }): Promise<WireSandbox>
  start(id: string): Promise<WireSandbox>
  stop(id: string): Promise<WireSandbox>
  /** On: it is neither frozen nor stopped when nobody uses it. */
  keepRunning(id: string, on: boolean): Promise<WireSandbox>
  /** Asks its computer again whether it answers (see `unreachable`). */
  check(id: string): Promise<WireSandbox>
  reset(id: string, opts: { keepWorkspace: boolean }): Promise<WireSandbox>
  remove(id: string): Promise<void>
  /** Starts a snapshot (answers `saving`; poll `getSnapshot` until `ready` or `failed`). */
  snapshot(id: string, body?: { name?: string; level?: WireSnapshotLevel; stop_first?: boolean }): Promise<WireSnapshot>
  listSnapshots(opts?: { sandbox?: string }): Promise<WireSnapshot[]>
  getSnapshot(snapId: string): Promise<WireSnapshot>
  deleteSnapshot(snapId: string): Promise<void>
  /** Puts a snapshot back into a sandbox (workspace files in place; disk and memory rebuild it). */
  restore(id: string, snapId: string): Promise<WireSandbox>
  /** What a "only these sites" sandbox reached, newest first (`group: 'host'` sums it up per host). */
  networkLog(id: string, opts?: { limit?: number; since?: number; group?: 'host' }): Promise<WireNetworkLog>
  /** Has an agent (`claude-code`) in this version ready for the sandbox, downloaded once for its machine; `path` is null where that is not possible. */
  prepareBrain(id: string, brain: { id: string; version: string }): Promise<{ path: string | null }>
  /** Records the desktop's own choice: `browser` (`chromium`, `chrome`, `edge` or `brave`) and/or the extra `firefox` app; it applies at the next start, and only what the admin allows. */
  desktopBrowser(id: string, choice: { browser?: 'chromium' | 'chrome' | 'edge' | 'brave'; firefox?: boolean }): Promise<WireSandbox>
  /** The person's own computers, and the windows they share from each. */
  computers(): Promise<WireComputer[]>
  /** The programs an agent may ask for on a computer. */
  computerApps(computer: string): Promise<WireComputerApp[]>
  /** Opens one and shares its windows. */
  openApp(computer: string, app: string): Promise<WireComputer['windows']>
  /** One action in one shared window of a computer. */
  act(computer: string, window: string, action: { do: 'read' | 'click' | 'type' | 'key' | 'scroll' | 'steps' | 'zoom' } & Record<string, unknown>): Promise<WireActed>
  /** envd for one sandbox, through the relay; calls choose their user with `userHeaders(user)`. */
  envd(id: string): EnvdClient
}

export function createSandboxApi(opts: { url: string; key: string; owner: string; fetch?: typeof fetch; timeoutMs?: number; headers?: Record<string, string> }): SandboxApi {
  const base = opts.url.replace(/\/+$/, '')
  const doFetch = opts.fetch ?? fetch
  const auth = { ...opts.headers, Authorization: `Bearer ${opts.key}`, 'X-Agentry-Owner': opts.owner }
  const seg = encodeURIComponent

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: { ...auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 180_000),
      })
    } catch (e) {
      throw new SandboxApiError(0, 'unreachable', `Agentry Sandbox is not reachable: ${(e as Error).message}`)
    }
    if (res.status === 204) return undefined as T
    const text = await res.text()
    let json: unknown
    try {
      json = text ? JSON.parse(text) : undefined
    } catch {
      json = undefined
    }
    if (!res.ok) {
      const err = (json as { error?: { code?: string; message?: string } } | undefined)?.error
      throw new SandboxApiError(res.status, err?.code ?? 'error', err?.message ?? `Agentry Sandbox answered ${String(res.status)}`)
    }
    return json as T
  }

  return {
    limits: async () => { const { object: _o, ...rest } = await call<WireLimits & { object: string }>('GET', '/v1/limits'); return rest },
    backends: async () => (await call<{ data: WireBackend[] }>('GET', '/v1/backends')).data,
    list: async () => (await call<{ data: WireSandbox[] }>('GET', '/v1/sandboxes')).data,
    get: (id) => call('GET', `/v1/sandboxes/${seg(id)}`),
    create: (body) => call('POST', '/v1/sandboxes', body),
    start: (id) => call('POST', `/v1/sandboxes/${seg(id)}/start`),
    stop: (id) => call('POST', `/v1/sandboxes/${seg(id)}/stop`),
    keepRunning: (id, on) => call('PUT', `/v1/sandboxes/${seg(id)}/keep-running`, { on }),
    check: (id) => call('POST', `/v1/sandboxes/${seg(id)}/check`),
    reset: (id, { keepWorkspace }) => call('POST', `/v1/sandboxes/${seg(id)}/reset`, { keep_workspace: keepWorkspace }),
    remove: (id) => call('DELETE', `/v1/sandboxes/${seg(id)}`),
    snapshot: (id, body = {}) => call('POST', `/v1/sandboxes/${seg(id)}/snapshots`, body),
    listSnapshots: async (o = {}) => (await call<{ data: WireSnapshot[] }>('GET', `/v1/snapshots${o.sandbox ? `?sandbox=${seg(o.sandbox)}` : ''}`)).data,
    getSnapshot: (snapId) => call('GET', `/v1/snapshots/${seg(snapId)}`),
    deleteSnapshot: (snapId) => call('DELETE', `/v1/snapshots/${seg(snapId)}`),
    restore: (id, snapId) => call('POST', `/v1/sandboxes/${seg(id)}/restore`, { snapshot: snapId }),
    networkLog: (id, o = {}) => call('GET', `/v1/sandboxes/${seg(id)}/network-log${o.limit !== undefined || o.since !== undefined || o.group ? `?${new URLSearchParams({ ...(o.limit !== undefined ? { limit: String(o.limit) } : {}), ...(o.since !== undefined ? { since: String(o.since) } : {}), ...(o.group ? { group: o.group } : {}) }).toString()}` : ''}`),
    prepareBrain: (id, brain) => call('POST', `/v1/sandboxes/${seg(id)}/brain`, brain),
    desktopBrowser: (id, choice) => call('PUT', `/v1/sandboxes/${seg(id)}/desktop-browser`, choice),
    computers: async () => (await call<{ data: WireComputer[] }>('GET', '/v1/computers')).data,
    computerApps: async (computer) => (await call<{ data: WireComputerApp[] }>('GET', `/v1/computers/${seg(computer)}/apps`)).data,
    openApp: async (computer, app) => (await call<{ data: WireComputer['windows'] }>('POST', `/v1/computers/${seg(computer)}/apps`, { app })).data,
    act: (computer, window, action) => call('POST', `/v1/computers/${seg(computer)}/windows/${seg(window)}/act`, action),
    envd: (id) => createEnvdClient({ baseUrl: `${base}/v1/sandboxes/${seg(id)}/envd`, accessToken: '', headers: auth, userVia: 'header', fetch: doFetch }),
  }
}
