/**
 * Sandbox lifecycle over a Store and a Backend: create from a template
 * snapshot, start, stop, reset, destroy, the envd endpoint and token, the idle
 * sweep, and startup reconciliation of records against the backend's own
 * labelled sandboxes.
 *
 * Every lifecycle change of one sandbox runs under that sandbox's lock and
 * re-reads its record first, so concurrent calls (a start racing a reset, a
 * delete during provisioning, the idle sweep) never act on stale state.
 * Quotas from `config.limits` cap how many sandboxes an owner (and the whole
 * service) may have and run, how fast they may be created, and how large a
 * template may make one.
 */
import type { Duplex } from 'node:stream'
import { randomBytes } from 'node:crypto'
import type { Limits, SandboxConfig } from './config.ts'
import { openSecrets, sealSecrets } from './crypto/secrets.ts'
import { createEnvdClient, type EnvdClient, type EnvdClientOptions } from './envd/client.ts'
import { envdToken } from './envd/token.ts'
import { stat, rename } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import { ACTIVITY_DAYS, ACTIVITY_PER_KEY } from './activity.ts'
import { ArchiveError, acceptUpload, receiveUpload } from './snapshots/archive.ts'
import { ensureSnapshotDir, removeSnapshotFile, removeStaleParts, snapshotFile } from './snapshots/files.ts'
import { restoreWorkspace, saveWorkspace } from './snapshots/workspace-tar.ts'
import { networkModeOf, NO_KVM_MESSAGE, NO_RUNSC_MESSAGE } from './backends/network-mode.ts'
import { normalizeSites } from '../images/network/policy.ts'
import { bootstrap } from './places/bootstrap.ts'
import { assignGpus } from './places/gpus.ts'
import { HostKeyChangedError, TransientPlaceError, type Driver, type Handle, type SnapshotRef } from './places/driver.ts'
import type { Place, PlaceRegistry } from './places/registry.ts'
import type { GpuInfo, NetworkMode, ProgressUpdate, SandboxRecord, SnapshotLevel, SnapshotRecord, Store, TemplateSpec } from './store/types.ts'

export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`)
    this.name = 'NotFoundError'
  }
}

/** A place could not be reached (HTTP 503 `place_unavailable`). */
export class PlaceUnavailableError extends Error {
  constructor(
    readonly placeName: string,
    readonly reason: string,
  ) {
    super(`Place '${placeName}' is unavailable: ${reason}`)
    this.name = 'PlaceUnavailableError'
  }
}

/** The earlier name, kept for the API client. */
export { PlaceUnavailableError as BackendUnavailableError }

/** A place is switched off; it keeps what it runs but takes no new work (HTTP 409 `place_disabled`). */
export class PlaceDisabledError extends Error {
  constructor(readonly placeName: string) {
    super(`Place '${placeName}' is disabled.`)
    this.name = 'PlaceDisabledError'
  }
}

/** A quota is used up (HTTP 429). */
export class QuotaExceededError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QuotaExceededError'
  }
}

/** A request asks for more than one sandbox may have (HTTP 400). */
export class LimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LimitError'
  }
}

/** Not enough free GPUs on a place (HTTP 409 `gpu_unavailable`). */
export class GpuUnavailableError extends Error {
  constructor(placeName: string, free: number, total: number) {
    super(`place '${placeName}' has ${String(free)} of ${String(total)} GPUs free`)
    this.name = 'GpuUnavailableError'
  }
}

/** Generic snapshots are off: no folder to keep them in (HTTP 400 `snapshots_off`). */
export class SnapshotsOffError extends Error {
  constructor() {
    super('Snapshots are off: set AGENTRY_SANDBOX_SNAPSHOT_DIR to a folder on the service host.')
    this.name = 'SnapshotsOffError'
  }
}

/** The snapshot is still saving or failed, so it cannot be used (HTTP 409 `snapshot_not_ready`). */
export class SnapshotNotReadyError extends Error {
  constructor(state: string) {
    super(`The snapshot is ${state}; only a ready snapshot can be restored.`)
    this.name = 'SnapshotNotReadyError'
  }
}

/** The place cannot reach ports inside its sandboxes (HTTP 501 `port_preview_unsupported`). */
export class PortPreviewUnsupportedError extends Error {
  constructor(place: string) {
    super(`${place} cannot preview ports yet.`)
    this.name = 'PortPreviewUnsupportedError'
  }
}

/** The owner of warm pool sandboxes (ready-made, not yet claimed). No caller can use this owner name. */
export const POOL_OWNER = '__agentry_pool__'
const isPool = (r: { owner: string }) => r.owner === POOL_OWNER

export interface CreateSandbox {
  name: string
  templateId?: string
  template?: TemplateSpec
  /** Id of the place to run on; else the template's, else the default place. */
  place?: string
  gpus?: number | 'all'
  /** Id of one of the owner's snapshots to start from. */
  snapshot?: string
}

export interface SnapshotInput {
  name?: string
  /** Default `workspace`. */
  level?: SnapshotLevel
  /** Stop the sandbox for the snapshot and start it again (native snapshots; a generic workspace snapshot reads a running sandbox, so it is taken live). */
  stopFirst?: boolean
}

export interface OwnerUsage {
  sandboxes: { used: number; max: number }
  running: { used: number; max: number }
  creates_last_hour: { used: number; max: number }
  max_cpus: number
  max_memory_mb: number
}

export interface SandboxService {
  create(owner: string, input: CreateSandbox): Promise<SandboxRecord>
  list(owner: string): Promise<SandboxRecord[]>
  get(owner: string, id: string): Promise<SandboxRecord>
  start(owner: string, id: string): Promise<SandboxRecord>
  stop(owner: string, id: string): Promise<SandboxRecord>
  reset(owner: string, id: string, opts: { keepWorkspace: boolean }): Promise<SandboxRecord>
  /** `force` (admin) forgets the record even when its place cannot be reached; whatever the machine left behind is logged. */
  destroy(owner: string, id: string, opts?: { force?: boolean }): Promise<void>
  touch(owner: string, id: string): Promise<void>
  /** Where to reach the sandbox's envd, and its access token; starts a stopped sandbox. */
  endpoint(owner: string, id: string): Promise<{ baseUrl: string; token: string; headers?: Record<string, string>; release?: () => void; /** Maps the requested envd user (SSH machine: `agent` is the login user). */ envdUser?: (requested: string) => string }>
  /** A byte stream to a port inside the sandbox (starts a stopped sandbox); throws PortPreviewUnsupportedError on places that cannot. */
  portConnect(owner: string, id: string, port: number): Promise<Duplex>
  /** A byte stream to a port of a sandbox that is awake, only to look at it: it is not started, thawed or counted as used. Undefined when it is not awake. */
  peek(owner: string, id: string, port: number): Promise<Duplex | undefined>
  /** On: the idle sweep neither freezes nor stops it. */
  keepRunning(owner: string, id: string, on: boolean): Promise<SandboxRecord>
  /** Marks a connection to the sandbox as open; the idle sweep skips it until the returned function is called. */
  beginUse(id: string): () => void
  sweepIdle(): Promise<string[]>
  /** Deletes what has been stopped and unused for `deleteStoppedDays`; answers what went. */
  sweepStopped(): Promise<{ id: string; lastUsedAt: number }[]>
  /** Brings the warm pool to the configured size (builds missing entries, removes stale ones); resolves when done. Failures are logged, not thrown. */
  refillPool(): Promise<void>
  reconcile(): Promise<{ adopted: string[]; missing: string[]; unknown: string[] }>
  /** The limits in force: the environment's defaults with any saved overrides applied. */
  limits(): Limits
  /** The owner's limits next to what they use now (the numbers the create checks use). */
  ownerUsage(owner: string): Promise<OwnerUsage>
  /** The saved overrides (what the admin changed), or an empty object. */
  limitOverrides(): Partial<Limits>
  /** Saves overrides (validated, merged over the environment's defaults) and applies them at once; `null` clears them. */
  setLimits(overrides: Partial<Limits> | null): Promise<Limits>
  /** The vendor browsers the admin allows on desktops (a subset of chrome, edge, brave, firefox; default none; Chromium is always allowed). */
  allowedBrowsers(): AllowedBrowser[]
  setAllowedBrowsers(list: unknown): Promise<AllowedBrowser[]>
  /** Records a desktop's own choice in its stored template (env AGENTRY_DESKTOP_BROWSER, AGENTRY_DESKTOP_FIREFOX); it applies at the next start. */
  chooseDesktopBrowser(owner: string, id: string, choice: { browser?: DesktopBrowser; firefox?: boolean }): Promise<SandboxRecord>
  /** Reads saved overrides from the store; call once at startup. */
  loadSettings(): Promise<void>
  /** Every owner's sandboxes, newest first (admin). */
  listEverything(): Promise<SandboxRecord[]>
  /** The owner of a sandbox (admin), or undefined when there is none. */
  ownerOf(id: string): Promise<string | undefined>
  /** Starts saving a snapshot of a sandbox (returns the `saving` record; the work runs in the background). */
  snapshot(owner: string, id: string, input?: SnapshotInput): Promise<SnapshotRecord>
  listSnapshots(owner: string, opts?: { sandboxId?: string }): Promise<SnapshotRecord[]>
  getSnapshot(owner: string, snapId: string): Promise<SnapshotRecord>
  /** Removes the snapshot's bytes (or cancels a save in progress) and its record. */
  deleteSnapshot(owner: string, snapId: string): Promise<void>
  /** The file behind a ready workspace snapshot, for a download (404, 400 for other levels, 409 when not ready). */
  snapshotDownload(owner: string, snapId: string): Promise<{ file: string; name: string; sizeBytes: number }>
  /** Keeps an uploaded tar (gzip or plain) as a new ready workspace snapshot with no source sandbox. */
  importSnapshot(owner: string, body: Readable, opts?: { name?: string; contentLength?: number }): Promise<SnapshotRecord>
  /** Puts a snapshot back into a sandbox of the same owner. */
  restore(owner: string, id: string, snapId: string): Promise<SandboxRecord>
  /** The levels a snapshot of a sandbox on this place can have. */
  snapshotLevels(placeId: string): SnapshotLevel[]
  /** Deletes expired snapshots; returns their ids. */
  sweepSnapshots(): Promise<string[]>
  /** Startup: saves that were interrupted become failed, leftover partial files are removed. */
  recoverSnapshots(): Promise<void>
  /** Every owner's snapshots, newest first (admin). */
  listEverySnapshot(): Promise<SnapshotRecord[]>
  /** The owner of a snapshot (admin). */
  snapshotOwnerOf(snapId: string): Promise<string | undefined>
  /** What a sandbox reached through the egress proxy, newest first; `group: 'host'` sums it up per host. `logged` is false unless the sandbox is on "only these sites". Times are ISO strings. */
  networkLog(owner: string, id: string, opts: { limit: number; since?: number; group?: 'host' }): Promise<{ logged: boolean; data: Record<string, unknown>[] }>
  /** Has an agent ready for this sandbox on its place's machine; `undefined` where a place shares none. */
  prepareBrain(owner: string, id: string, brain: { id: string; version: string }): Promise<string | undefined>
  /** Changes a sandbox's network mode / allowed sites and reapplies it to a running sandbox. */
  setNetwork(owner: string, id: string, input: { network?: NetworkMode; allowedSites?: string[] }): Promise<SandboxRecord>
  /** A template's list of allowed sites changed: sandboxes made from it that are on "only these sites" take the new list now. */
  templateChanged(owner: string, templateId: string, spec: TemplateSpec): Promise<void>
  /** Reads what the places' egress proxies logged into the store and prunes old entries; returns how many were new. */
  collectNetworkLog(): Promise<number>
  /** Test hook: replaces the limits in place. */
  setLimitsForTest?(limits: Partial<Limits>): void
}

/** How long and how much of what a sandbox reached through the egress proxy is kept. */
const NET_LOG_DAYS = 7
const NET_LOG_PER_SANDBOX = 5000

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Errors that mean a place (Docker, ...) could not be reached, as opposed to a sandbox failing. */
const CONNECTION = /ECONNREFUSED|ENOENT|EPIPE|ECONNRESET|EHOSTUNREACH|ETIMEDOUT|socket hang up|timeout|connect EACCES/i
function unavailable(place: string, e: unknown): PlaceUnavailableError | undefined {
  if (e instanceof PlaceUnavailableError) return e
  if (e instanceof TransientPlaceError) return new PlaceUnavailableError(place, message(e))
  const code = (e as { code?: unknown }).code
  const text = `${typeof code === 'string' ? code : ''} ${message(e)}`
  return CONNECTION.test(text) ? new PlaceUnavailableError(place, `not reachable: ${message(e)}`) : undefined
}

type Provision = (driver: Driver, id: string, handle: Handle, spec: TemplateSpec, progress?: (p: ProgressUpdate) => void) => Promise<Handle>

export function createSandboxService(deps: {
  store: Store
  places: PlaceRegistry
  config: SandboxConfig
  now?: () => number
  /** Where the DSH runtime tar comes from (Docker: the runtime image); none when absent. */
  dshRuntime?: (() => Promise<Buffer>) | null
  /** Replaces the shared bootstrap (tests with no real envd behind the driver). */
  provision?: Provision
  /** Replaces the envd client (tests with a stand-in that runs commands locally). */
  envdClient?: (opts: EnvdClientOptions) => EnvdClient
}): SandboxService {
  const { store, places, config } = deps
  const RUNTIME_REF = config.dshRuntimeImage || 'dsh'
  const provision: Provision =
    deps.provision ?? ((driver, id, handle, spec, progress) => bootstrap(driver, id, handle, spec, { secret: config.secret, dshRuntime: deps.dshRuntime ?? null, startTimeoutMs: config.startTimeoutMs, dshRef: RUNTIME_REF, allowedBrowsers: () => allowed, ...(progress ? { progress } : {}) }))
  const now = deps.now ?? Date.now
  const makeEnvd = deps.envdClient ?? createEnvdClient
  const snaps = config.snapshots
  /** Saves in progress, so a delete can cancel one. */
  const saving = new Map<string, AbortController>()
  let limits: Limits = { ...config.limits }
  let overrides: Partial<Limits> = {}
  const LIMITS_KEY = 'limits'
  const DESKTOP_KEY = 'desktop'
  let allowed: AllowedBrowser[] = []
  const locks = new Map<string, Promise<unknown>>()
  const inUse = new Map<string, number>()
  const creations = new Map<string, number[]>()

  /** Runs `fn` after every earlier operation on the same sandbox has settled. */
  function locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(id) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(fn)
    const tail = run.catch(() => {})
    locks.set(id, tail)
    void tail.then(() => {
      if (locks.get(id) === tail) locks.delete(id)
    })
    return run
  }

  /** The place a sandbox runs on; one that is no longer configured counts as unavailable. */
  function placeOf(r: SandboxRecord): Place {
    const p = places.get(r.backend)
    if (!p) throw new PlaceUnavailableError(r.backend, 'the place is no longer configured')
    return p
  }

  /** Calls a place's driver, turning connection failures into PlaceUnavailableError. */
  async function call<T>(place: Place, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (e) {
      throw unavailable(place.name, e) ?? e
    }
  }

  /** For calls that put work on the place (create, start, reset): it must be enabled and answer. */
  async function mustAvailable(place: Place): Promise<void> {
    if (!place.enabled) throw new PlaceDisabledError(place.name)
    const a = await place.probe()
    if (!a.ok) {
      if (a.hostKeyChanged) throw new HostKeyChangedError()
      throw new PlaceUnavailableError(place.name, a.reason)
    }
  }

  /** The GPUs a place has now: what its driver reports, else what was stored when it was added. */
  async function gpusOf(place: Place): Promise<GpuInfo[]> {
    const p = await place.probe()
    return p.ok && p.gpus && p.gpus.length > 0 ? p.gpus : place.gpus
  }

  const heldBy = (r: SandboxRecord): string[] => (r.handle.gpuIds ? r.handle.gpuIds.split(',').filter(Boolean) : [])
  /** A handle with the GPU assignment released; the GPUs it had are remembered so the next start prefers them. */
  const withoutGpus = (h: Handle): Handle => {
    const { gpuIds, lastGpuIds, paused: _paused, ...rest } = h
    const last = gpuIds ?? lastGpuIds
    return last ? { ...rest, lastGpuIds: last } : rest
  }
  /** A handle holding exactly these GPUs. */
  const withGpus = (h: Handle, ids: string[]): Handle => {
    const { lastGpuIds: _l, gpuIds: _g, ...rest } = h
    return ids.length > 0 ? { ...rest, gpuIds: ids.join(',') } : rest
  }
  /** No machine exists yet (the assignment alone does not make one). */
  const noMachine = (h: Handle) => Object.keys(h).filter((k) => k !== 'gpuIds' && k !== 'lastGpuIds').length === 0

  /**
   * Gives the sandbox its GPUs, exclusively: under the place's GPU lock, the free ones are the place's
   * minus those held by other sandboxes' handles; the assignment is saved on this sandbox's handle
   * before the lock is released, so concurrent starts never see the same GPU as free.
   */
  function reserveGpus(place: Place, r: SandboxRecord): Promise<{ record: SandboxRecord; gpuIds: string[] }> {
    const want = r.template.gpus ?? 0
    if (want === 0) return Promise.resolve({ record: r, gpuIds: [] })
    return locked(`gpus:${place.id}`, async () => {
      const gpus = await gpusOf(place)
      const held = new Set((await store.sandboxes.listAll()).filter((o) => o.id !== r.id && o.backend === place.id).flatMap(heldBy))
      const free = gpus.filter((g) => !held.has(g.uuid))
      // The GPUs it had before are preferred when still free: the same devices mean the container need not be recreated.
      const last = (r.handle.lastGpuIds ?? '').split(',').filter(Boolean)
      const same = want !== 'all' && last.length === want ? free.filter((g) => last.includes(g.uuid)) : []
      const chosen = same.length === want ? same : assignGpus(free, want, gpus.length)
      if (!chosen) throw new GpuUnavailableError(place.name, free.length, gpus.length)
      const gpuIds = chosen.map((g) => g.uuid)
      return { record: await save(r, { handle: withGpus(r.handle, gpuIds) }), gpuIds }
    })
  }

  /** Runs the driver's create then the shared bootstrap; a failed bootstrap leaves nothing behind. */
  async function makeMachine(place: Place, r: SandboxRecord, gpuIds: string[], progress: (p: ProgressUpdate) => void, from?: SnapshotRef): Promise<Handle> {
    progress({ stage: 'starting' })
    const handle = await call(place, () =>
      from ? place.driver.createFromSnapshot!(r.id, r.owner, r.template, { gpuIds, progress, runtimeRef: RUNTIME_REF }, from) : place.driver.create(r.id, r.owner, r.template, { gpuIds, progress, runtimeRef: RUNTIME_REF }),
    )
    try {
      const done = await call(place, () => provision(place.driver, r.id, handle, r.template, progress))
      return withGpus(done, gpuIds)
    } catch (e) {
      await place.driver.destroy(r.id, handle, { keepWorkspace: false }).catch(() => {})
      throw e
    }
  }

  async function load(owner: string, id: string): Promise<SandboxRecord> {
    const r = await store.sandboxes.get(id, owner)
    if (!r) throw new NotFoundError('sandbox')
    return r
  }

  /**
   * A driver keeps a per-sandbox secret (E2B's envd access token) in its handle under a `secret.` key.
   * Saving moves those keys, sealed, into `handleSecrets`; `dh(r)` puts them back for the driver. A save
   * whose handle carries none leaves the stored secrets alone.
   */
  const SECRET_PREFIX = 'secret.'
  const dh = (r: SandboxRecord): Handle => {
    if (!r.handleSecrets) return r.handle
    const opened = openSecrets(config.secret, r.handleSecrets)
    return { ...r.handle, ...Object.fromEntries(Object.entries(opened).map(([k, v]) => [SECRET_PREFIX + k, v])) }
  }

  async function save(r: SandboxRecord, patch: Parameters<Store['sandboxes']['update']>[2]): Promise<SandboxRecord> {
    if (patch.handle && Object.keys(patch.handle).some((k) => k.startsWith(SECRET_PREFIX))) {
      const secrets: Record<string, string> = {}
      const rest: Handle = {}
      for (const [k, v] of Object.entries(patch.handle)) {
        if (k.startsWith(SECRET_PREFIX)) secrets[k.slice(SECRET_PREFIX.length)] = v
        else rest[k] = v
      }
      patch = { ...patch, handle: rest, handleSecrets: sealSecrets(config.secret, { ...(r.handleSecrets ? openSecrets(config.secret, r.handleSecrets) : {}), ...secrets }) }
    }
    const u = await store.sandboxes.update(r.id, r.owner, patch)
    if (!u) throw new NotFoundError('sandbox')
    return u
  }

  // ---- limits ----

  const ownerLimit = (owner: string, key: 'maxPerOwner' | 'maxRunningPerOwner' | 'maxCreatesPerHour') => limits.owners[owner]?.[key] ?? limits[key]
  const isRunning = (r: SandboxRecord) => r.state === 'running' || r.state === 'provisioning'

  function checkResources(t: TemplateSpec): void {
    if (t.resources?.cpus !== undefined && t.resources.cpus > limits.maxCpus) throw new LimitError(`A sandbox may use at most ${String(limits.maxCpus)} CPUs.`)
    if (t.resources?.memoryMb !== undefined && t.resources.memoryMb > limits.maxMemoryMb) throw new LimitError(`A sandbox may use at most ${String(limits.maxMemoryMb)} MB of memory.`)
  }

  /** One more running sandbox for `owner`, besides `except`. */
  async function checkRunning(owner: string, place: Place, except?: string): Promise<void> {
    const all = (await store.sandboxes.listAll()).filter((r) => !isPool(r))
    const running = all.filter((r) => isRunning(r) && r.id !== except)
    const onPlace = running.filter((r) => r.backend === place.id).length
    if (place.maxRunning !== null && onPlace >= place.maxRunning) throw new QuotaExceededError(`Place '${place.name}' is running its maximum of ${String(place.maxRunning)} sandboxes. Try again later.`)
    const mine = running.filter((r) => r.owner === owner).length
    const maxMine = ownerLimit(owner, 'maxRunningPerOwner')
    if (mine >= maxMine) throw new QuotaExceededError(`You already have ${String(mine)} running sandboxes (limit ${String(maxMine)}). Stop one first.`)
    if (running.length >= limits.maxRunningTotal) throw new QuotaExceededError(`The sandbox service is running its maximum of ${String(limits.maxRunningTotal)} sandboxes. Try again later.`)
  }

  function checkRate(owner: string): void {
    const t = now()
    const recent = (creations.get(owner) ?? []).filter((x) => x > t - 3_600_000)
    const max = ownerLimit(owner, 'maxCreatesPerHour')
    if (recent.length >= max) throw new QuotaExceededError(`You may create or reset at most ${String(max)} sandboxes per hour. Try again later.`)
    recent.push(t)
    creations.set(owner, recent)
  }

  async function checkCreate(owner: string, place: Place): Promise<void> {
    const all = (await store.sandboxes.listAll()).filter((r) => !isPool(r))
    const mine = all.filter((r) => r.owner === owner).length
    const maxMine = ownerLimit(owner, 'maxPerOwner')
    if (mine >= maxMine) throw new QuotaExceededError(`You already have ${String(mine)} sandboxes (limit ${String(maxMine)}). Delete one first.`)
    if (all.length >= limits.maxTotal) throw new QuotaExceededError(`The sandbox service is at its maximum of ${String(limits.maxTotal)} sandboxes.`)
    await checkRunning(owner, place)
    checkRate(owner)
  }

  // ---- lifecycle (callers hold the sandbox lock) ----

  /** Writes progress updates to the record in order; `close` waits for the last one so none lands after the final save. */
  function progressWriter(r: SandboxRecord) {
    let chain: Promise<unknown> = Promise.resolve()
    let closed = false
    let last = ''
    return {
      report(p: ProgressUpdate) {
        const same = JSON.stringify(p)
        if (closed || same === last) return
        last = same
        chain = chain.then(() => store.sandboxes.update(r.id, r.owner, { progress: { ...p, updatedAt: now() } })).catch(() => {})
      },
      async close() {
        closed = true
        await chain
      },
    }
  }

  async function build(r: SandboxRecord, from?: SnapshotRef): Promise<SandboxRecord> {
    const writer = progressWriter(r)
    try {
      const place = placeOf(r)
      const reserved = await reserveGpus(place, r)
      const handle = await makeMachine(place, reserved.record, reserved.gpuIds, writer.report, from)
      await writer.close()
      const t = now()
      return await save(r, { state: 'running', handle, error: null, progress: null, startedAt: t, lastUsedAt: t })
    } catch (e) {
      // A failed start releases its GPUs.
      await writer.close()
      await store.sandboxes.update(r.id, r.owner, { state: 'failed', error: message(e), handle: {}, progress: null })
      throw e
    }
  }

  /** Thaws a frozen sandbox (callers hold its lock); a sandbox that is not frozen is returned as is. */
  async function thaw(r: SandboxRecord): Promise<SandboxRecord> {
    if (r.handle.paused !== 'true') return r
    const place = placeOf(r)
    if (place.driver.resume) await call(place, () => place.driver.resume!(dh(r)))
    const { paused: _p, ...rest } = r.handle
    return save(r, { handle: rest })
  }

  /**
   * Puts a changed network policy onto a running sandbox (callers hold its lock): the rules, and, when the proxy
   * came or went, the variables envd gives new processes. Programs already running keep their old ones.
   */
  async function applyNetwork(record: SandboxRecord, spec: TemplateSpec): Promise<SandboxRecord> {
    const r = await thaw(record)
    const place = placeOf(r)
    if (!place.driver.maintain) return r
    const next = await call(place, () => place.driver.maintain!(r.id, dh(r), spec))
    if (!next || next.proxy === r.handle.proxy) return r
    // envd merges variables, so ones that no longer apply are blanked (an empty HTTP_PROXY means none).
    const stale = Object.keys(place.driver.envdEnv?.(dh(r)) ?? {}).map((key) => [key, ''])
    const envVars = { ...Object.fromEntries(stale), ...place.driver.envdEnv?.(next), ...spec.env }
    const ep = await call(place, () => place.driver.envdEndpoint(next))
    try {
      const accessToken = ep.token ?? envdToken(config.secret, r.id)
      const envd = makeEnvd({ baseUrl: ep.baseUrl, accessToken, ...(ep.headers ? { headers: ep.headers } : {}) })
      await call(place, () => envd.init({ accessToken, defaultUser: place.driver.agentUser ?? 'agent', defaultWorkdir: spec.workspacePath ?? '/workspace', envVars }))
    } finally {
      ep.release?.()
    }
    // Saved last: if envd could not be told, the next change tries again.
    const { proxy: _old, ...rest } = r.handle
    return save(r, { handle: next.proxy ? { ...rest, proxy: next.proxy } : rest })
  }

  async function doStart(owner: string, id: string): Promise<SandboxRecord> {
    const r = await load(owner, id)
    if (r.state === 'deleting') throw new NotFoundError('sandbox')
    const place = placeOf(r)
    if (r.state === 'running' && (await call(place, () => place.driver.status(dh(r)))) === 'running') return thaw(r)
    await mustAvailable(place)
    await checkRunning(owner, place, id)
    if (noMachine(r.handle)) return build(await save(r, { state: 'provisioning', error: null }))
    let reserved: { record: SandboxRecord; gpuIds: string[] } | undefined
    try {
      reserved = await reserveGpus(place, r)
      const started = await call(place, () => place.driver.start(r.id, dh(r), r.template, { gpuIds: reserved!.gpuIds }))
      let handle: Handle
      try {
        handle = await call(place, () => provision(place.driver, r.id, started, r.template))
      } catch (e) {
        await place.driver.stop(started).catch(() => {})
        throw e
      }
      handle = withGpus(handle, reserved.gpuIds)
      const t = now()
      return await save(r, { state: 'running', handle, error: null, startedAt: t, lastUsedAt: t })
    } catch (e) {
      if (e instanceof GpuUnavailableError) throw e
      // A failed start releases its GPUs.
      if (!(e instanceof PlaceUnavailableError)) await save(r, { state: 'failed', error: message(e), handle: withoutGpus(r.handle) })
      else if (reserved) await save(r, { handle: withoutGpus(r.handle) }).catch(() => {})
      throw e
    }
  }


  // ---- snapshots ----

  const SNAPSHOT_LEVELS: SnapshotLevel[] = ['workspace', 'disk', 'memory']
  const nativeLevels = (place: Place): SnapshotLevel[] => place.driver.capabilities.snapshots ?? []
  const levelsOf = (place: Place): SnapshotLevel[] => SNAPSHOT_LEVELS.filter((l) => nativeLevels(place).includes(l) || (l === 'workspace' && snaps.dir !== null))

  /** Moves a driver's `secret.` keys out of a snapshot handle and seals them. */
  function sealSnapHandle(h: Handle): { handle: Handle; handleSecrets: string | null } {
    const secrets: Record<string, string> = {}
    const rest: Handle = {}
    for (const [k, v] of Object.entries(h)) {
      if (k.startsWith(SECRET_PREFIX)) secrets[k.slice(SECRET_PREFIX.length)] = v
      else rest[k] = v
    }
    return { handle: rest, handleSecrets: Object.keys(secrets).length > 0 ? sealSecrets(config.secret, secrets) : null }
  }
  const refOf = (s: SnapshotRecord): SnapshotRef => ({
    id: s.id,
    level: s.level,
    handle: s.handleSecrets ? { ...s.handle, ...Object.fromEntries(Object.entries(openSecrets(config.secret, s.handleSecrets)).map(([k, v]) => [SECRET_PREFIX + k, v])) } : s.handle,
  })

  /** What a call that reads or writes a running sandbox's files through envd needs. */
  interface EnvdUse {
    envd: EnvdClient
    /** The envd user that may read and write the whole workspace. */
    user: string
    /** Who owns the workspace files. */
    agent: string
    workspace: string
  }
  async function envdOf(r: SandboxRecord): Promise<{ use: EnvdUse; release: () => void }> {
    const place = placeOf(r)
    const ep = await call(place, () => place.driver.envdEndpoint(dh(r)))
    const accessToken = ep.token ?? envdToken(config.secret, r.id)
    const agent = place.driver.agentUser ?? 'agent'
    return {
      use: { envd: makeEnvd({ baseUrl: ep.baseUrl, accessToken, ...(ep.headers ? { headers: ep.headers } : {}) }), user: place.driver.capabilities.runsAsRoot ? 'root' : agent, agent, workspace: r.template.workspacePath ?? '/workspace' },
      release: () => ep.release?.(),
    }
  }

  async function stopNow(owner: string, id: string): Promise<SandboxRecord> {
    const r = await load(owner, id)
    if (!noMachine(r.handle)) {
      const place = placeOf(r)
      // A frozen machine is thawed first (the driver also does, for places where stopping a frozen one fails).
      if (r.handle.paused === 'true') await call(place, async () => { await place.driver.resume?.(dh(r)) }).catch(() => {})
      await call(place, () => place.driver.stop(dh(r)))
    }
    return save(r, { state: 'stopped', handle: withoutGpus(r.handle) })
  }

  /**
   * Runs `fn` with the sandbox running and its envd reachable. The sandbox lock is held only to get it running
   * (so a long copy does not freeze the sandbox's other calls); a sandbox that was stopped is stopped again after.
   */
  async function withEnvd<T>(owner: string, id: string, fn: (u: EnvdUse) => Promise<T>): Promise<T> {
    let end = () => {}
    const prep = await locked(id, async () => {
      const wasStopped = (await load(owner, id)).state !== 'running'
      const r = await doStart(owner, id)
      const e = await envdOf(r)
      end = service.beginUse(id)
      return { ...e, wasStopped }
    })
    try {
      return await fn(prep.use)
    } finally {
      prep.release()
      end()
      if (prep.wasStopped) await locked(id, () => stopNow(owner, id)).catch(() => {})
    }
  }

  /** Removes whatever holds a snapshot's bytes. A place that is gone has nothing we can reach; one that does not answer throws. */
  async function dropBytes(snap: SnapshotRecord): Promise<void> {
    if (snap.place === 'service') {
      if (snaps.dir !== null) await removeSnapshotFile(snaps.dir, snap.id)
      return
    }
    const place = places.get(snap.place)
    if (!place) {
      console.warn(`[agentry-sandbox] snapshot ${snap.id} was kept on place ${snap.place}, which is no longer configured; its data was not removed`)
      return
    }
    if (place.driver.deleteSnapshot) await call(place, () => place.driver.deleteSnapshot!(refOf(snap)))
  }

  async function usableSnapshot(owner: string, snapId: string): Promise<SnapshotRecord> {
    const snap = await store.snapshots.get(snapId, owner)
    if (!snap) throw new NotFoundError('snapshot')
    if (snap.state !== 'ready') throw new SnapshotNotReadyError(snap.state)
    return snap
  }

  /** Extracts a generic snapshot into a running sandbox. */
  async function extractInto(r: SandboxRecord, snap: SnapshotRecord, clear: boolean): Promise<void> {
    if (snaps.dir === null) throw new SnapshotsOffError()
    const { use, release } = await envdOf(r)
    try {
      await restoreWorkspace(use.envd, { user: use.user, workspace: use.workspace, file: snapshotFile(snaps.dir, snap.id), owner: use.agent, clear })
    } finally {
      release()
    }
  }

  async function takeNative(owner: string, sandboxId: string, rec: SnapshotRecord, stopFirst: boolean): Promise<{ handle: Handle; sizeBytes?: number }> {
    const run = async () => {
      const r = await load(owner, sandboxId)
      const place = placeOf(r)
      return call(place, () => place.driver.snapshot!(r.id, dh(r), r.template, { snapId: rec.id, level: rec.level, name: rec.name }))
    }
    if (stopFirst) {
      return locked(sandboxId, async () => {
        const wasRunning = (await load(owner, sandboxId)).state === 'running'
        if (wasRunning) await stopNow(owner, sandboxId)
        try {
          return await run()
        } finally {
          if (wasRunning) await doStart(owner, sandboxId).catch(() => {})
        }
      })
    }
    const end = service.beginUse(sandboxId)
    try {
      await locked(sandboxId, async () => { await thaw(await load(owner, sandboxId)) })
      return await run()
    } finally {
      end()
    }
  }

  /** The background half of `snapshot`: takes it, then marks the record ready or failed. */
  async function runSnapshot(rec: SnapshotRecord, generic: boolean, stopFirst: boolean, signal: AbortSignal): Promise<void> {
    const { owner, sandboxId } = rec
    try {
      let out: { handle: Handle; sizeBytes?: number }
      if (generic) {
        const dir = snaps.dir!
        const bytes = await withEnvd(owner, sandboxId, (u) => saveWorkspace(u.envd, { user: u.user, workspace: u.workspace, file: snapshotFile(dir, rec.id), maxBytes: snaps.maxBytes, signal }))
        out = { handle: { file: `${rec.id}.tar.gz` }, sizeBytes: bytes }
      } else {
        out = await takeNative(owner, sandboxId, rec, stopFirst)
      }
      const sealed = sealSnapHandle(out.handle)
      const done = await store.snapshots.update(rec.id, owner, { state: 'ready', handle: sealed.handle, handleSecrets: sealed.handleSecrets, sizeBytes: out.sizeBytes ?? null, error: null })
      // Deleted while it was being taken: nothing refers to the bytes any more.
      if (!done) await dropBytes({ ...rec, handle: sealed.handle, handleSecrets: sealed.handleSecrets }).catch(() => {})
    } catch (e) {
      if (generic) await removeSnapshotFile(snaps.dir!, rec.id).catch(() => {})
      await store.snapshots.update(rec.id, owner, { state: 'failed', error: message(e).slice(0, 500) }).catch(() => {})
    }
  }

  async function restoreGeneric(r: SandboxRecord, snap: SnapshotRecord): Promise<SandboxRecord> {
    if (snaps.dir === null) throw new SnapshotsOffError()
    const wasStopped = r.state !== 'running'
    const running = await doStart(r.owner, r.id)
    try {
      await extractInto(running, snap, true)
    } finally {
      if (wasStopped) await stopNow(r.owner, r.id).catch(() => {})
    }
    return save(await load(r.owner, r.id), { lastUsedAt: now() })
  }

  async function restoreNative(r: SandboxRecord, snap: SnapshotRecord): Promise<SandboxRecord> {
    const place = placeOf(r)
    if (snap.place !== r.backend) throw new LimitError(`this ${snap.level} snapshot is kept on place '${snap.place}'; it can only be restored into a sandbox there`)
    if (!place.driver.restoreSnapshot) throw new LimitError(`place '${place.name}' cannot restore ${snap.level} snapshots`)
    await mustAvailable(place)
    await checkRunning(r.owner, place, r.id)
    let current = r
    try {
      const reserved = await reserveGpus(place, r)
      current = reserved.record
      const restored = await call(place, () => place.driver.restoreSnapshot!(r.id, dh(r), r.template, refOf(snap), { gpuIds: reserved.gpuIds }))
      const handle = await call(place, () => provision(place.driver, r.id, restored, r.template))
      const t = now()
      return await save(current, { state: 'running', handle: withGpus(handle, reserved.gpuIds), error: null, startedAt: t, lastUsedAt: t })
    } catch (e) {
      await store.sandboxes.update(r.id, r.owner, { state: 'failed', error: message(e), handle: {} })
      throw e
    }
  }

  /** Logs what a forgotten sandbox may have left on its place (ids only, never credentials). */
  function forgotten(r: SandboxRecord, why: string): void {
    const left = Object.entries(r.handle).filter(([k]) => k === 'containerId' || k === 'volume').map(([k, v]) => `${k}=${v}`).join(' ')
    console.warn(`[agentry-sandbox] forgot sandbox ${r.id} on place ${r.backend} without cleaning it up (${why}); it may have left behind: ${left || 'nothing recorded'}`)
  }

  // ---- warm pool ----

  /** Pool entries are ready-made sandboxes (created, provisioned, stopped) with no owner yet; a create that matches claims one. */
  const imageOfSpec = (t: TemplateSpec) => t.image ?? config.defaultImage

  /** Whether a create's template could be served by a pool entry made from `imageOfSpec(template)`: only env and network differ from a plain one. */
  function poolable(template: TemplateSpec, place: Place, hasSnapshot: boolean): boolean {
    if (hasSnapshot || config.warmPool.length === 0 || !place.driver.claim || place.id !== places.default().id) return false
    if (!config.warmPool.some((w) => w.image === imageOfSpec(template))) return false
    if ((template.packages ?? []).length > 0 || (template.setupCommands ?? []).length > 0 || (template.files ?? []).length > 0) return false
    if (template.gpus !== undefined && template.gpus !== 0) return false
    if (template.resources !== undefined && Object.keys(template.resources).length > 0) return false
    // A profile volume can only be mounted when the container is made, so a create that wants one never claims.
    if (template.profileKey !== undefined) return false
    if (template.isolation !== undefined) return false
    return template.workspacePath === undefined || template.workspacePath === '/workspace'
  }

  /**
   * Moves a pool entry to `owner` and starts it with the owner's env and network. The record is the source of truth for
   * the owner (Docker labels cannot change); the driver moves the machine onto the owner's network. A failure removes the
   * entry and answers undefined, so the caller creates normally.
   */
  async function claimFromPool(owner: string, name: string, template: TemplateSpec, templateId: string | null, place: Place): Promise<SandboxRecord | undefined> {
    const image = imageOfSpec(template)
    const current = await place.driver.currentImageId?.(image).catch(() => undefined)
    const candidates = (await store.sandboxes.listAll()).filter((r) => isPool(r) && r.state === 'stopped' && r.backend === place.id && imageOfSpec(r.template) === image && !(current && r.handle.imageId && r.handle.imageId !== current))
    for (const c of candidates) {
      const claimed = await locked(c.id, async () => {
        const r = await store.sandboxes.getAny(c.id)
        if (!r || !isPool(r) || r.state !== 'stopped') return undefined
        try {
          const handle = await call(place, () => place.driver.claim!(r.id, dh(r), owner))
          const moved = await store.sandboxes.update(r.id, POOL_OWNER, { owner, name, template: structuredClone(template), templateId, handle, state: 'provisioning', error: null })
          if (!moved) return undefined
          return await doStart(owner, r.id)
        } catch (e) {
          console.warn(`[agentry-sandbox] could not claim pooled sandbox ${r.id}, creating a new one: ${message(e)}`)
          await place.driver.destroy(r.id, {}, { keepWorkspace: false }).catch(() => {})
          const holder = (await store.sandboxes.getAny(r.id))?.owner
          if (holder) await store.sandboxes.delete(r.id, holder).catch(() => {})
          return undefined
        }
      })
      if (claimed) {
        void refillPool()
        return claimed
      }
    }
    return undefined
  }

  async function dropPoolEntry(id: string): Promise<void> {
    await locked(id, async () => {
      const r = await store.sandboxes.getAny(id)
      if (!r || !isPool(r)) return
      const place = places.get(r.backend)
      if (place) await place.driver.destroy(r.id, dh(r), { keepWorkspace: false }).catch(() => {})
      await store.sandboxes.delete(id, POOL_OWNER).catch(() => {})
    })
  }

  /** Makes one pool entry: the same create and bootstrap as any sandbox, owned by nobody, then stopped. */
  async function buildPoolEntry(place: Place, image: string): Promise<boolean> {
    const record: SandboxRecord = {
      id: `sbx_${randomBytes(16).toString('hex')}`,
      owner: POOL_OWNER,
      name: 'warm pool',
      backend: place.id,
      template: { image, place: place.id },
      templateId: null,
      state: 'provisioning',
      handle: {},
      handleSecrets: null,
      error: null,
      progress: null,
      createdAt: now(),
      startedAt: null,
      lastUsedAt: null,
    }
    await store.sandboxes.insert(record)
    return locked(record.id, async () => {
      try {
        await build(record)
        await stopNow(POOL_OWNER, record.id)
        return true
      } catch (e) {
        console.warn(`[agentry-sandbox] could not make a warm pool sandbox from ${image}: ${message(e)}`)
        await place.driver.destroy(record.id, {}, { keepWorkspace: false }).catch(() => {})
        await store.sandboxes.delete(record.id, POOL_OWNER).catch(() => {})
        return false
      }
    })
  }

  async function refillOnce(): Promise<void> {
    const entries = (await store.sandboxes.listAll()).filter(isPool)
    if (entries.length === 0 && config.warmPool.length === 0) return
    const place = places.default()
    const wanted = new Map(config.warmPool.map((w) => [w.image, w.count]))
    const usable = place.enabled && place.driver.claim !== undefined && (await place.probe()).ok
    const fresh = new Map<string, number>()
    for (const e of entries) {
      const image = imageOfSpec(e.template)
      const current = e.backend === place.id ? await place.driver.currentImageId?.(image).catch(() => undefined) : undefined
      const old = current !== undefined && e.handle.imageId !== undefined && e.handle.imageId !== current
      const left = (fresh.get(image) ?? 0) >= (wanted.get(image) ?? 0)
      // Failed entries, images no longer wanted, a rebuilt image, a changed place and surplus entries go; machines being made (or claimed) stay.
      const gone = e.state === 'failed' || ((e.state === 'stopped') && (!wanted.has(image) || old || left || e.backend !== place.id))
      if (gone) await dropPoolEntry(e.id)
      else if (e.state === 'stopped' || e.state === 'provisioning') fresh.set(image, (fresh.get(image) ?? 0) + 1)
    }
    if (!usable) return
    for (const [image, count] of wanted) {
      for (let have = fresh.get(image) ?? 0; have < count; have++) {
        if (!(await buildPoolEntry(place, image))) return
      }
    }
  }

  let refilling: Promise<void> | undefined
  let refillAgain = false
  function refillPool(): Promise<void> {
    if (refilling) {
      refillAgain = true
      return refilling
    }
    refilling = (async () => {
      do {
        refillAgain = false
        await refillOnce().catch((e: unknown) => console.warn(`[agentry-sandbox] warm pool refill failed: ${message(e)}`))
      } while (refillAgain)
    })().finally(() => { refilling = undefined })
    return refilling
  }

  let sweeping: Promise<string[]> | undefined
  /** Deletes one sandbox and all that is its own. Its lock is held by the caller. Answers its place, for `releaseOwner`. */
  async function remove(owner: string, id: string, force: boolean): Promise<Place | undefined> {
    const r = await load(owner, id)
    const place = places.get(r.backend)
    // Nothing to clean up through: the place was removed or can no longer be built. The record is forgotten.
    if (!place) {
      forgotten(r, 'the place is no longer configured')
      await store.sandboxes.delete(id, owner)
      return undefined
    }
    try {
      if (r.handle.paused === 'true') await call(place, async () => { await place.driver.resume?.(dh(r)) }).catch(() => {})
      await call(place, () => place.driver.destroy(r.id, dh(r), { keepWorkspace: false }))
    } catch (e) {
      if (!force) throw e
      forgotten(r, message(e))
    }
    await store.sandboxes.delete(id, owner)
    await store.networkLog.deleteFor(id).catch(() => {})
    return place
  }

  async function released(owner: string, place: Place | undefined): Promise<void> {
    if (place && (await store.sandboxes.list(owner)).length === 0 && place.driver.releaseOwner) await place.driver.releaseOwner(owner).catch(() => {})
  }

  /** Whether a sandbox is old enough to be deleted by itself. Anything unsure stays. */
  const forgettable = (r: SandboxRecord) =>
    !isPool(r) && r.state === 'stopped' && r.keepRunning !== true && r.handle.paused !== 'true' && !inUse.has(r.id) &&
    typeof r.lastUsedAt === 'number' && r.lastUsedAt > 0 && r.lastUsedAt <= now() - config.deleteStoppedDays * 86_400_000

  const sweepStoppedOnce = async (): Promise<{ id: string; lastUsedAt: number }[]> => {
    const gone: { id: string; lastUsedAt: number }[] = []
    if (config.deleteStoppedDays <= 0) return gone
    for (const snapshot of (await store.sandboxes.listAll()).filter(forgettable)) {
      // A place that is away, off or no longer configured keeps its sandboxes: nothing there could be removed.
      const place = places.get(snapshot.backend)
      if (!place?.enabled || !(await place.probe()).ok) continue
      try {
        const done = await locked(snapshot.id, async () => {
          const r = await store.sandboxes.getAny(snapshot.id)
          if (!r || !forgettable(r)) return undefined
          if ((await store.snapshots.list(r.owner, { sandboxId: r.id })).some((s) => s.state === 'saving')) return undefined
          // Started by other means than this service: it is in use.
          if (!noMachine(r.handle) && (await call(place, () => place.driver.status(dh(r)))) === 'running') return undefined
          await remove(r.owner, r.id, false)
          return r
        })
        if (!done) continue
        gone.push({ id: done.id, lastUsedAt: done.lastUsedAt! })
        await released(done.owner, place)
      } catch (e) {
        console.warn(`[agentry-sandbox] could not delete the stopped sandbox ${snapshot.id}: ${message(e)}`)
      }
    }
    return gone
  }
  let deleting: Promise<{ id: string; lastUsedAt: number }[]> | undefined

  const sweepOnce = async (): Promise<string[]> => {
    const stopped: string[] = []
    // A place that does not answer is skipped: waiting out its timeouts would stall every other place's upkeep.
    const up = new Set<string>()
    await Promise.all(places.list().map(async (p) => { if ((await p.probe()).ok) up.add(p.id) }))
    for (const snapshot of await store.sandboxes.listAll()) {
      if (snapshot.state !== 'running' || !up.has(snapshot.backend)) continue
      await locked(snapshot.id, async () => {
        const r = await store.sandboxes.getAny(snapshot.id)
        if (!r || r.state !== 'running') return
        // An open connection is a use. Written down now and then, so that a restart does not make the sandbox look long unused.
        if (inUse.has(r.id) && (r.lastUsedAt ?? 0) <= now() - 3_600_000) await save(r, { lastUsedAt: now() })
        const last = r.lastUsedAt ?? r.startedAt ?? r.createdAt
        const idle = !inUse.has(r.id) && r.keepRunning !== true
        if (idle && last <= now() - config.idleStopMinutes * 60_000) {
          try {
            const place = placeOf(r)
            if (r.handle.paused === 'true') await call(place, async () => { await place.driver.resume?.(dh(r)) }).catch(() => {})
            await call(place, () => place.driver.stop(dh(r)))
            await save(r, { state: 'stopped', handle: withoutGpus(r.handle) })
            stopped.push(r.id)
          } catch {
            // Leave it running; the next sweep tries again.
          }
          return
        }
        // Still running: keep its network rules in place (a host firewall reload drops them).
        const place = places.get(r.backend)
        // Idle long enough: freeze it in place (memory, windows and half-filled forms kept); any use thaws it.
        if (place?.driver.pause && config.pauseMinutes > 0 && r.handle.paused !== 'true' && idle && last <= now() - config.pauseMinutes * 60_000) {
          try {
            await call(place, () => place.driver.pause!(dh(r)))
            await save(r, { handle: { ...r.handle, paused: 'true' } })
          } catch (e) {
            console.warn(`[agentry-sandbox] could not freeze sandbox ${r.id}: ${message(e)}`)
          }
          return
        }
        if (place?.driver.maintain) await place.driver.maintain(r.id, dh(r), r.template).catch(() => {})
      })
    }
    const after = await store.sandboxes.listAll()
    for (const p of places.list()) {
      if (!p.driver.rest || !up.has(p.id)) continue
      await p.driver.rest(after.some((r) => r.backend === p.id && (isRunning(r) || r.state === 'provisioning'))).catch((e: unknown) => console.warn(`[agentry-sandbox] could not turn off the machine of ${p.name}: ${message(e)}`))
    }
    void refillPool()
    return stopped
  }

  /** Per place: the time of the newest proxy log line read (the next read starts just before it; the store ignores repeats). */
  const netLogSeen = new Map<string, number>()
  let lastNetLogPrune = 0

  const service: SandboxService = {
    async create(owner, input) {
      let template: TemplateSpec = input.template ?? {}
      let templateId: string | null = null
      if (input.templateId) {
        const t = await store.templates.get(input.templateId, owner)
        if (!t) throw new NotFoundError('template')
        template = { ...t.spec, ...input.template }
        templateId = t.id
      }
      // Starting from a snapshot: a generic one (files only) goes on any place; a native one only where it was taken.
      let from: SnapshotRecord | undefined
      if (input.snapshot !== undefined) {
        from = await usableSnapshot(owner, input.snapshot)
        if (from.place === 'service') {
          if (snaps.dir === null) throw new SnapshotsOffError()
        } else {
          const asked = input.place ?? template.place
          if (asked !== undefined && asked !== from.place) throw new LimitError(`this ${from.level} snapshot is kept on place '${from.place}'; a sandbox made from it must run there`)
          const source = await store.sandboxes.get(from.sandboxId, owner)
          template = { ...(source?.template ?? {}), ...template }
        }
      }
      const placeId = input.place ?? template.place ?? (from && from.place !== 'service' ? from.place : places.default().id)
      const place = places.get(placeId)
      if (!place) throw new LimitError(`no place '${placeId}'`)
      if (from && from.place !== 'service' && !place.driver.createFromSnapshot) throw new LimitError(`place '${place.name}' cannot start a sandbox from a ${from.level} snapshot`)
      const gpus = input.gpus ?? template.gpus
      template = { ...template, place: placeId, ...(gpus !== undefined ? { gpus } : {}) }
      const allowed = place.driver.capabilities.templateFields
      for (const field of Object.keys(template) as (keyof TemplateSpec)[]) {
        if (template[field] === undefined || field === 'place' || field === 'workspacePath' || field === 'profileKey') continue
        if (field === 'gpus' || field === 'allowedSites' || field === 'isolation') continue
        if (!allowed.includes(field)) throw new LimitError(`place '${place.name}' does not support '${field}'${place.driver.fieldHints?.[field] ? `: ${place.driver.fieldHints[field]}` : ''}`)
      }
      checkResources(template)
      const mode = networkModeOf(template)
      if (!place.driver.capabilities.networkModes.includes(mode)) {
        throw new LimitError(`place '${place.name}' does not offer the network mode '${mode}'${mode === 'sites' ? ' (only these sites needs a Docker place)' : ''}`)
      }
      if (template.isolation === 'strong') {
        if (gpus !== undefined && gpus !== 0) throw new LimitError('GPU templates cannot use strong isolation (gVisor does not fully support GPUs)')
        if (!place.driver.capabilities.isolation.includes('strong')) throw new LimitError(`place '${place.name}' does not offer strong isolation`)
      }
      if (template.isolation === 'vm') {
        if (gpus !== undefined && gpus !== 0) throw new LimitError('a full virtual machine cannot use GPUs')
        if (template.profileKey !== undefined) throw new LimitError('a full virtual machine cannot use a saved browser profile yet')
        if (!place.driver.capabilities.isolation.includes('vm')) throw new LimitError(`place '${place.name}' does not offer full virtual machines`)
        if (from && from.place !== 'service') throw new LimitError(`a full virtual machine cannot start from a ${from.level} snapshot kept on its place`)
      }
      await mustAvailable(place)
      if (template.isolation === 'vm') {
        const probed = await place.probe()
        if (probed.ok && probed.vm === false) throw new LimitError(NO_KVM_MESSAGE)
      }
      if (template.isolation === 'strong') {
        const probed = await place.probe()
        if (probed.ok && probed.runsc === false) throw new LimitError(NO_RUNSC_MESSAGE)
      }
      if (gpus !== undefined && gpus !== 0 && (await gpusOf(place)).length === 0) throw new LimitError(`place '${place.name}' has no GPUs`)
      await checkCreate(owner, place)
      if (poolable(template, place, input.snapshot !== undefined)) {
        const claimed = await claimFromPool(owner, input.name, template, templateId, place)
        if (claimed) return claimed
      }
      const id = `sbx_${randomBytes(16).toString('hex')}`
      if (template.workspacePath === undefined && place.driver.defaultWorkspace) template = { ...template, workspacePath: place.driver.defaultWorkspace(id) }
      const record: SandboxRecord = {
        id,
        owner,
        name: input.name,
        backend: place.id,
        template: structuredClone(template),
        templateId,
        state: 'provisioning',
        handle: {},
        handleSecrets: null,
        error: null,
        progress: null,
        createdAt: now(),
        startedAt: null,
        lastUsedAt: null,
      }
      await store.sandboxes.insert(record)
      // A create that fails leaves nothing behind: the caller gets the reason and never learned the id,
      // so a kept failed record would only count against the owner's limits.
      return locked(record.id, async () => {
        try {
          const built = await build(record, from && from.place !== 'service' ? refOf(from) : undefined)
          // A generic snapshot's files go over the template's (it set the sandbox up first).
          if (from && from.place === 'service') await extractInto(built, from, false)
          return built
        } catch (e) {
          // The backend cleans up a create it could not finish; this also covers one that died half-way.
          await place.driver.destroy(record.id, {}, { keepWorkspace: false }).catch(() => {})
          await store.sandboxes.delete(record.id, owner).catch(() => {})
          throw e
        }
      })
    },

    list: (owner) => store.sandboxes.list(owner),
    get: load,

    start(owner, id) {
      return locked(id, () => doStart(owner, id))
    },

    stop(owner, id) {
      // Stopping is a use: the days until a stopped sandbox is deleted start here.
      return locked(id, async () => save(await stopNow(owner, id), { lastUsedAt: now() }))
    },

    reset(owner, id, { keepWorkspace }) {
      return locked(id, async () => {
        const r = await load(owner, id)
        checkResources(r.template)
        const place = placeOf(r)
        if (keepWorkspace && !place.driver.capabilities.keepFilesOnReset) throw new LimitError('this place cannot keep files on reset; reset without keeping files')
        await mustAvailable(place)
        await checkRunning(owner, place, id)
        checkRate(owner)
        if (r.handle.paused === 'true') await call(place, async () => { await place.driver.resume?.(dh(r)) }).catch(() => {})
        await call(place, () => place.driver.destroy(r.id, dh(r), { keepWorkspace }))
        return build(await save(r, { state: 'provisioning', handle: {}, error: null }))
      })
    },

    async destroy(owner, id, opts = {}) {
      const place = await locked(id, () => remove(owner, id, opts.force === true))
      await released(owner, place)
    },

    async networkLog(owner, id, { limit, since, group }) {
      const r = await load(owner, id)
      const entries = await store.networkLog.list(id, owner, { limit: group ? 5000 : limit, ...(since !== undefined ? { since } : {}) })
      const logged = networkModeOf(r.template) === 'sites'
      if (!group) return { logged, data: entries.map((e) => ({ at: new Date(e.at).toISOString(), sandbox_id: e.sandboxId, host: e.host, port: e.port, allowed: e.allowed, bytes_in: e.bytesIn, bytes_out: e.bytesOut })) }
      // Newest first, so the first entry of a host is its latest.
      const hosts = new Map<string, { host: string; count: number; last_at: string; allowed: boolean }>()
      for (const e of entries) {
        const h = hosts.get(e.host)
        if (h) h.count += 1
        else hosts.set(e.host, { host: e.host, count: 1, last_at: new Date(e.at).toISOString(), allowed: e.allowed })
      }
      return { logged, data: [...hosts.values()].slice(0, limit) }
    },

    async prepareBrain(owner, id, brain) {
      const r = await load(owner, id)
      // A full VM has disks of its own and none of the machine's volumes.
      return r.template.isolation === 'vm' ? undefined : placeOf(r).driver.prepareBrain?.(brain.id, brain.version)
    },

    async setNetwork(owner, id, input) {
      return locked(id, async () => {
        const r = await load(owner, id)
        const place = places.get(r.backend)
        if (!place) throw new LimitError('the place for this sandbox is no longer configured')
        const network = input.network ?? networkModeOf(r.template)
        if (!place.driver.capabilities.networkModes.includes(network)) {
          throw new LimitError(`place '${place.name}' does not offer the network mode '${network}'${network === 'sites' ? ' (only these sites needs a supported place)' : ''}`)
        }
        const allowedSites = input.allowedSites !== undefined ? normalizeSites(input.allowedSites) : (r.template.allowedSites ?? [])
        const next: TemplateSpec = { ...r.template, network, allowedSites }
        const out = await save(r, { template: next })
        return r.state === 'running' ? applyNetwork(out, next) : out
      })
    },

    async templateChanged(owner, templateId, spec) {
      if (networkModeOf(spec) !== 'sites') return
      for (const mine of await store.sandboxes.list(owner)) {
        if (mine.templateId !== templateId || networkModeOf(mine.template) !== 'sites') continue
        await locked(mine.id, async () => {
          const r = await load(owner, mine.id)
          const next: TemplateSpec = { ...r.template, allowedSites: spec.allowedSites ?? [] }
          await save(r, { template: next })
          const place = places.get(r.backend)
          if (r.state === 'running' && place?.driver.maintain) await call(place, () => place.driver.maintain!(r.id, dh(r), next))
        }).catch(() => {})
      }
    },

    async collectNetworkLog() {
      let added = 0
      for (const place of places.list()) {
        if (!place.driver.collectNetworkLog || !place.enabled || !(await place.probe()).ok) continue
        try {
          const lines = await place.driver.collectNetworkLog(netLogSeen.get(place.id) ?? now() - 10 * 60_000)
          const rows: Parameters<Store['networkLog']['append']>[0] = []
          for (const { id, ...line } of lines) {
            const sandbox = line.sandboxId ? await store.sandboxes.getAny(line.sandboxId) : undefined
            if (sandbox) rows.push({ ...line, owner: sandbox.owner, key: `${place.id}:${id}` })
          }
          if (rows.length > 0) await store.networkLog.append(rows)
          added += rows.length
          const newest = lines.reduce((m, l) => Math.max(m, l.at), 0)
          if (newest > 0) netLogSeen.set(place.id, newest - 2000)
        } catch (e) {
          console.warn(`[agentry-sandbox] could not read the network log of ${place.name}: ${message(e)}`)
        }
      }
      if (now() - lastNetLogPrune > 5 * 60_000) {
        lastNetLogPrune = now()
        await store.networkLog.prune(now() - NET_LOG_DAYS * 86_400_000, NET_LOG_PER_SANDBOX).catch(() => {})
        await store.activity.prune(now() - ACTIVITY_DAYS * 86_400_000, ACTIVITY_PER_KEY).catch(() => {})
      }
      return added
    },

    async touch(owner, id) {
      const r = await load(owner, id)
      await save(r, { lastUsedAt: now() })
      if (r.handle.paused === 'true') await locked(id, async () => { await thaw(await load(owner, id)) })
    },

    async endpoint(owner, id) {
      const r = await locked(id, () => doStart(owner, id))
      const place = placeOf(r)
      const { baseUrl, token, headers, release } = await call(place, () => place.driver.envdEndpoint(dh(r)))
      return { baseUrl, token: token ?? envdToken(config.secret, r.id), ...(headers ? { headers } : {}), ...(release ? { release } : {}), ...(place.driver.envdUser ? { envdUser: place.driver.envdUser.bind(place.driver) } : {}) }
    },

    async portConnect(owner, id, port) {
      const r = await locked(id, () => doStart(owner, id))
      const place = placeOf(r)
      if (!place.driver.portConnect) throw new PortPreviewUnsupportedError(place.name)
      return call(place, () => place.driver.portConnect!(dh(r), port))
    },

    async peek(owner, id, port) {
      const r = await load(owner, id)
      const place = placeOf(r)
      const known = place.known()
      if (known && !known.ok) throw new PlaceUnavailableError(place.name, known.reason)
      if (r.state !== 'running' || r.handle.paused === 'true') return undefined
      if (!place.driver.portConnect) throw new PortPreviewUnsupportedError(place.name)
      return call(place, () => place.driver.portConnect!(dh(r), port))
    },

    keepRunning(owner, id, on) {
      return locked(id, async () => {
        const r = await load(owner, id)
        // Using the switch is a use: turned off, it gets the usual time before it stops.
        const saved = await save(r, { keepRunning: on, lastUsedAt: now() })
        return on && saved.state === 'running' ? thaw(saved) : saved
      })
    },

    beginUse(id) {
      inUse.set(id, (inUse.get(id) ?? 0) + 1)
      let done = false
      return () => {
        if (done) return
        done = true
        const n = (inUse.get(id) ?? 1) - 1
        if (n <= 0) inUse.delete(id)
        else inUse.set(id, n)
        void store.sandboxes.getAny(id).then((r) => r && store.sandboxes.update(id, r.owner, { lastUsedAt: now() })).catch(() => {})
      }
    },

    refillPool,

    sweepIdle() {
      // One sweep at a time: a slow sweep and the next timer tick never stop the same sandbox twice.
      sweeping ??= sweepOnce().finally(() => { sweeping = undefined })
      return sweeping
    },

    sweepStopped() {
      deleting ??= sweepStoppedOnce().finally(() => { deleting = undefined })
      return deleting
    },


    async reconcile() {
      const records = await store.sandboxes.listAll()
      const adopted: string[] = []
      const missing: string[] = []
      const unknown: string[] = []
      for (const place of places.list()) {
        // A place that does not answer is left alone: its sandboxes keep their recorded state.
        const probe = await place.probe()
        if (!probe.ok) continue
        let managed: Awaited<ReturnType<Driver['listManaged']>>
        try {
          managed = await place.driver.listManaged()
        } catch {
          continue
        }
        const byId = new Map(managed.map((m) => [m.id, m]))
        const mine = records.filter((r) => r.backend === place.id)
        for (const r of mine) {
          const m = byId.get(r.id)
          if (!m) {
            if (r.state === 'provisioning' || r.state === 'running' || r.state === 'stopped') {
              await save(r, { state: 'failed', error: 'sandbox container is missing', handle: withoutGpus(r.handle) })
              missing.push(r.id)
            }
            continue
          }
          const status = await call(place, () => place.driver.status(m.handle))
          const merged: Handle = { ...r.handle, ...m.handle, provisioned: r.handle.provisioned ?? m.handle.provisioned ?? 'true' }
          // A machine that is not running holds no GPUs. A frozen container keeps its flag; one found thawed (or stopped) drops it.
          const { paused: _frozen, ...unfrozen } = merged
          const frozen = status === 'running' && m.handle.paused === 'true'
          const handle = status === 'running' ? { ...unfrozen, ...(frozen ? { paused: 'true' } : {}) } : withoutGpus(merged)
          await save(r, { handle, state: status === 'running' ? 'running' : r.state === 'deleting' ? 'deleting' : 'stopped' })
          adopted.push(r.id)
        }
        const known = new Set(records.map((r) => r.id))
        unknown.push(...managed.filter((m) => !known.has(m.id)).map((m) => m.id))
      }
      return { adopted, missing, unknown }
    },

    async ownerUsage(owner) {
      const mine = await store.sandboxes.list(owner)
      const t = now()
      return {
        sandboxes: { used: mine.length, max: ownerLimit(owner, 'maxPerOwner') },
        running: { used: mine.filter(isRunning).length, max: ownerLimit(owner, 'maxRunningPerOwner') },
        creates_last_hour: { used: (creations.get(owner) ?? []).filter((x) => x > t - 3_600_000).length, max: ownerLimit(owner, 'maxCreatesPerHour') },
        max_cpus: limits.maxCpus,
        max_memory_mb: limits.maxMemoryMb,
      }
    },

    limits() {
      return structuredClone(limits)
    },

    limitOverrides() {
      return structuredClone(overrides)
    },

    async setLimits(next) {
      const clean = next === null ? {} : validateLimits(next)
      await store.settings.set(LIMITS_KEY, Object.keys(clean).length > 0 ? clean : undefined)
      overrides = clean
      limits = { ...config.limits, ...clean, owners: { ...config.limits.owners, ...(clean.owners ?? {}) } }
      return structuredClone(limits)
    },

    allowedBrowsers() {
      return [...allowed]
    },

    async setAllowedBrowsers(list) {
      if (!Array.isArray(list) || list.some((b) => typeof b !== 'string' || !(b === 'chromium' || (ALLOWED_BROWSERS as readonly string[]).includes(b)))) {
        throw new LimitError(`allowed_browsers must be a list of ${ALLOWED_BROWSERS.join(', ')}`)
      }
      const clean = ALLOWED_BROWSERS.filter((b) => list.includes(b))
      await store.settings.set(DESKTOP_KEY, clean.length > 0 ? { allowed_browsers: clean } : undefined)
      allowed = [...clean]
      return [...allowed]
    },

    async chooseDesktopBrowser(owner, id, choice) {
      if (choice.browser !== undefined && !DESKTOP_BROWSERS.includes(choice.browser)) throw new LimitError(`browser must be one of ${DESKTOP_BROWSERS.join(', ')}`)
      return locked(id, async () => {
        const r = await load(owner, id)
        const env: Record<string, string> = { ...(r.template.env ?? {}) }
        if (choice.browser !== undefined) {
          if (choice.browser === 'chromium') delete env[DESKTOP_ENV]
          else env[DESKTOP_ENV] = choice.browser
        }
        if (choice.firefox !== undefined) {
          if (choice.firefox) env[DESKTOP_FIREFOX_ENV] = '1'
          else delete env[DESKTOP_FIREFOX_ENV]
        }
        const { env: _e, ...rest } = r.template
        return save(r, { template: Object.keys(env).length > 0 ? { ...rest, env } : rest })
      })
    },

    async loadSettings() {
      // An older saved { browser: 'chrome' } or { allow_chrome: true } reads as ['chrome'].
      const savedDesktop = (await store.settings.get(DESKTOP_KEY)) as { allowed_browsers?: unknown; allow_chrome?: unknown; browser?: unknown } | undefined
      allowed = Array.isArray(savedDesktop?.allowed_browsers)
        ? ALLOWED_BROWSERS.filter((b) => (savedDesktop.allowed_browsers as unknown[]).includes(b))
        : savedDesktop?.allow_chrome === true || savedDesktop?.browser === 'chrome' ? ['chrome'] : []
      const saved = await store.settings.get(LIMITS_KEY)
      if (saved === undefined) return
      try {
        overrides = validateLimits(saved)
        limits = { ...config.limits, ...overrides, owners: { ...config.limits.owners, ...(overrides.owners ?? {}) } }
      } catch {
        // A saved value that no longer validates is ignored; the environment's limits stay in force.
      }
    },

    async listEverything() {
      return (await store.sandboxes.listAll()).sort((a, b) => b.createdAt - a.createdAt)
    },

    async ownerOf(id) {
      return (await store.sandboxes.getAny(id))?.owner
    },

    async snapshot(owner, id, input = {}) {
      const r = await load(owner, id)
      const level = input.level ?? 'workspace'
      if (!SNAPSHOT_LEVELS.includes(level)) throw new LimitError(`level must be one of ${SNAPSHOT_LEVELS.join(', ')}`)
      const place = placeOf(r)
      const generic = level === 'workspace' && snaps.dir !== null
      if (!generic && r.template.isolation === 'vm') throw new LimitError(`${level} snapshots of a full virtual machine are not possible${snaps.dir !== null ? '; save its files (level workspace) instead' : ''}`)
      if (!generic && !nativeLevels(place).includes(level)) {
        if (level === 'workspace') throw new SnapshotsOffError()
        const can = levelsOf(place)
        throw new LimitError(`place '${place.name}' cannot take ${level} snapshots${can.length > 0 ? ` (it can take: ${can.join(', ')})` : ''}`)
      }
      const mine = (await store.snapshots.list(owner)).filter((x) => x.state !== 'failed').length
      if (mine >= snaps.maxPerOwner) throw new QuotaExceededError(`You already have ${String(mine)} snapshots (limit ${String(snaps.maxPerOwner)}). Delete one first.`)
      const t = now()
      const rec: SnapshotRecord = {
        id: `snap_${randomBytes(16).toString('hex')}`,
        owner,
        sandboxId: id,
        place: generic ? 'service' : place.id,
        level,
        name: input.name?.trim() || `${r.name} ${new Date(t).toISOString().slice(0, 16).replace('T', ' ')}`,
        state: 'saving',
        handle: {},
        handleSecrets: null,
        sizeBytes: null,
        error: null,
        createdAt: t,
        expiresAt: snaps.days > 0 ? t + snaps.days * 86_400_000 : null,
      }
      if (generic) await ensureSnapshotDir(snaps.dir!)
      await store.snapshots.insert(rec)
      const abort = new AbortController()
      saving.set(rec.id, abort)
      void runSnapshot(rec, generic, input.stopFirst === true, abort.signal).finally(() => saving.delete(rec.id))
      return rec
    },

    listSnapshots: (owner, opts) => store.snapshots.list(owner, opts),

    async getSnapshot(owner, snapId) {
      const snap = await store.snapshots.get(snapId, owner)
      if (!snap) throw new NotFoundError('snapshot')
      return snap
    },

    async deleteSnapshot(owner, snapId) {
      const snap = await store.snapshots.get(snapId, owner)
      if (!snap) throw new NotFoundError('snapshot')
      saving.get(snapId)?.abort()
      await dropBytes(snap)
      await store.snapshots.delete(snapId, owner)
    },

    async snapshotDownload(owner, snapId) {
      const snap = await usableSnapshot(owner, snapId)
      if (snap.level !== 'workspace' || snap.place !== 'service') throw new LimitError(`only a files-only (workspace) snapshot can be downloaded; this one is ${snap.level} on place '${snap.place}'`)
      if (snaps.dir === null) throw new SnapshotsOffError()
      const file = snapshotFile(snaps.dir, snap.id)
      let size: number
      try {
        size = (await stat(file)).size
      } catch {
        throw new LimitError('the snapshot file is missing on the service host')
      }
      return { file, name: snap.name, sizeBytes: size }
    },

    async importSnapshot(owner, body, opts = {}) {
      if (snaps.dir === null) throw new SnapshotsOffError()
      if (snaps.maxPerOwner === 0) throw new QuotaExceededError('Saving snapshots is turned off.')
      const mine = (await store.snapshots.list(owner)).filter((x) => x.state !== 'failed').length
      if (mine >= snaps.maxPerOwner) throw new QuotaExceededError(`You already have ${String(mine)} snapshots (limit ${String(snaps.maxPerOwner)}). Delete one first.`)
      if (opts.contentLength !== undefined && opts.contentLength > snaps.importMaxBytes) throw new ArchiveError(`the upload is larger than ${String(Math.floor(snaps.importMaxBytes / 1024 / 1024))} MB`, true)
      await ensureSnapshotDir(snaps.dir)
      const id = `snap_${randomBytes(16).toString('hex')}`
      const file = snapshotFile(snaps.dir, id)
      const part = `${file}.part`
      await receiveUpload(body, part, snaps.importMaxBytes)
      const size = await acceptUpload(part, snaps.importMaxBytes)
      await rename(part, file)
      const t = now()
      const rec: SnapshotRecord = {
        id,
        owner,
        sandboxId: '',
        place: 'service',
        level: 'workspace',
        name: opts.name?.trim() || `Uploaded ${new Date(t).toISOString().slice(0, 16).replace('T', ' ')}`,
        state: 'ready',
        handle: { file: `${id}.tar.gz` },
        handleSecrets: null,
        sizeBytes: size,
        error: null,
        createdAt: t,
        expiresAt: snaps.days > 0 ? t + snaps.days * 86_400_000 : null,
      }
      try {
        await store.snapshots.insert(rec)
      } catch (e) {
        await removeSnapshotFile(snaps.dir, id).catch(() => {})
        throw e
      }
      return rec
    },

    restore(owner, id, snapId) {
      return locked(id, async () => {
        const r = await load(owner, id)
        const snap = await usableSnapshot(owner, snapId)
        return snap.place === 'service' ? restoreGeneric(r, snap) : restoreNative(r, snap)
      })
    },

    snapshotLevels(placeId) {
      const place = places.get(placeId)
      return place ? levelsOf(place) : []
    },

    async sweepSnapshots() {
      const gone: string[] = []
      for (const snap of await store.snapshots.listExpired(now())) {
        if (snap.state === 'saving') continue
        try {
          await dropBytes(snap)
          await store.snapshots.delete(snap.id, snap.owner)
          gone.push(snap.id)
        } catch (e) {
          console.warn(`[agentry-sandbox] could not remove expired snapshot ${snap.id}: ${message(e)}`)
        }
      }
      return gone
    },

    async recoverSnapshots() {
      if (snaps.dir !== null) {
        await ensureSnapshotDir(snaps.dir)
        await removeStaleParts(snaps.dir)
      }
      for (const snap of await store.snapshots.listAll()) {
        if (snap.state !== 'saving' || saving.has(snap.id)) continue
        await store.snapshots.update(snap.id, snap.owner, { state: 'failed', error: 'the service restarted while the snapshot was being taken' })
      }
    },

    async listEverySnapshot() {
      return (await store.snapshots.listAll()).sort((a, b) => b.createdAt - a.createdAt)
    },

    async snapshotOwnerOf(snapId) {
      return (await store.snapshots.getAny(snapId))?.owner
    },

    setLimitsForTest(next) {
      limits = { ...limits, ...next }
    },
  }
  return service
}

const COUNT_KEYS = ['maxPerOwner', 'maxRunningPerOwner', 'maxTotal', 'maxRunningTotal', 'maxCreatesPerHour'] as const
const OWNER_KEYS = ['maxPerOwner', 'maxRunningPerOwner', 'maxCreatesPerHour'] as const

/** The template env variable that holds a desktop's own browser choice. */
export const DESKTOP_ENV = 'AGENTRY_DESKTOP_BROWSER'
/** The template env variable that turns on the extra Firefox app (`1`). */
export const DESKTOP_FIREFOX_ENV = 'AGENTRY_DESKTOP_FIREFOX'
export type DesktopBrowser = 'chromium' | 'chrome' | 'edge' | 'brave'
export const DESKTOP_BROWSERS: readonly DesktopBrowser[] = ['chromium', 'chrome', 'edge', 'brave']
/** What an admin can allow: the vendor browsers a desktop may choose, and Firefox as an extra app. */
export type AllowedBrowser = 'chrome' | 'edge' | 'brave' | 'firefox'
export const ALLOWED_BROWSERS: readonly AllowedBrowser[] = ['chrome', 'edge', 'brave', 'firefox']

/** Checks limit overrides from the admin page; throws LimitError naming the bad field. Unknown keys are refused. */
export function validateLimits(raw: unknown): Partial<Limits> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new LimitError('limits must be an object')
  const r = raw as Record<string, unknown>
  const out: Partial<Limits> = {}
  const count = (key: string, v: unknown): number => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 100_000) throw new LimitError(`${key} must be a whole number from 0 to 100000`)
    return v
  }
  for (const key of Object.keys(r)) {
    const v = r[key]
    if ((COUNT_KEYS as readonly string[]).includes(key)) out[key as (typeof COUNT_KEYS)[number]] = count(key, v)
    else if (key === 'maxCpus') {
      if (typeof v !== 'number' || !(v >= 0.1 && v <= 256)) throw new LimitError('maxCpus must be a number from 0.1 to 256')
      out.maxCpus = v
    } else if (key === 'maxMemoryMb') {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 128 || v > 1_048_576) throw new LimitError('maxMemoryMb must be a whole number from 128 to 1048576')
      out.maxMemoryMb = v
    } else if (key === 'owners') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new LimitError('owners must be an object of owner to limits')
      const owners: Limits['owners'] = {}
      for (const [owner, o] of Object.entries(v as Record<string, unknown>)) {
        if (!owner.trim() || owner.length > 200) throw new LimitError('owner names must be 1-200 characters')
        if (!o || typeof o !== 'object' || Array.isArray(o)) throw new LimitError(`owners.${owner} must be an object`)
        const entry: Limits['owners'][string] = {}
        for (const [k, n] of Object.entries(o as Record<string, unknown>)) {
          if (!(OWNER_KEYS as readonly string[]).includes(k)) throw new LimitError(`owners.${owner}.${k} is not a per-owner limit`)
          entry[k as (typeof OWNER_KEYS)[number]] = count(`owners.${owner}.${k}`, n)
        }
        owners[owner] = entry
      }
      out.owners = owners
    } else throw new LimitError(`${key} is not a limit`)
  }
  return out
}
