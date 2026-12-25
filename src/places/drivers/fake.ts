import { connect } from 'node:net'
/**
 * An in-memory Driver for tests (here and in Agentry's API): records every
 * call, can fail the next start, go unavailable, lose or invent sandboxes,
 * and point `envdEndpoint` at any URL (a fake envd).
 */
import type { GpuInfo, SnapshotLevel, TemplateSpec } from '../../store/types.ts'
import type { Availability, Driver, Handle } from '../driver.ts'

export interface FakeKnobs {
  calls: string[]
  /** The GPU uuids last given to each sandbox's create or start. */
  gpuIds: Map<string, string[]>
  failNextStart(reason: string): void
  setAvailable(ok: boolean, reason?: string): void
  /** Whether `probe` says gVisor (`runsc`) is installed (default: not reported). */
  setRunsc(installed: boolean | undefined): void
  /** Whether `probe` says full virtual machines can run (default: not reported). */
  setVm(able: boolean | undefined): void
  /** Drops a sandbox as if its container vanished. */
  forget(id: string): void
  /** Adds a managed sandbox the service has no record of. */
  adoptForeign(id: string, owner: string): void
  /** The GPUs `probe` reports. */
  setGpus(gpus: GpuInfo[]): void
  /** Where `envdEndpoint` points (default `http://127.0.0.1:1`). */
  setEndpoint(baseUrl: string): void
  /** Delays every create by `ms` (to test calls racing a provisioning sandbox). */
  setCreateDelay(ms: number): void
  failNextCreate(reason: string): void
  /** Makes every Docker-facing call fail like an unreachable daemon (undefined restores). */
  failConnections(message: string | undefined): void
  /** The native snapshot levels the fake reports (default none); the snapshot methods exist either way. */
  setSnapshotLevels(levels: SnapshotLevel[]): void
  /** The native snapshots the fake holds, by snapshot id. */
  snapshots: Map<string, { sandboxId: string; level: SnapshotLevel; secret?: string }>
  failNextSnapshot(reason: string): void
  /** Ids of machines that are frozen (`pause`); `status` still says running. */
  paused: Set<string>
  /** The image id `currentImageId` reports (default `img-1`); machines made earlier keep the one they were made with. */
  setImageId(id: string): void
  /** Each machine's current owner as the driver knows it (changes on `claim`). */
  owners: Map<string, string>
}

export type FakeDriver = Driver & FakeKnobs

export function createFakeDriver(): FakeDriver {
  let gpus: GpuInfo[] = []
  const boxes = new Map<string, { owner: string; running: boolean }>()
  let failure: string | undefined
  let createFailure: string | undefined
  let createDelay = 0
  let connection: string | undefined
  const down = () => {
    if (connection !== undefined) throw Object.assign(new Error(connection), { code: 'ECONNREFUSED' })
  }
  let availability: Availability = { ok: true, version: 'fake' }
  let runsc: boolean | undefined
  let vm: boolean | undefined
  let baseUrl = 'http://127.0.0.1:1'
  const calls: string[] = []
  const snapshots = new Map<string, { sandboxId: string; level: SnapshotLevel; secret?: string }>()
  let snapshotFailure: string | undefined
  const capabilities: Driver['capabilities'] = { persistent: true, reset: true, keepFilesOnReset: true, isolated: true, runsIn: 'container', network: true, networkModes: ['open', 'sites', 'off'], isolation: ['standard', 'strong'], resources: false, gpu: false, envdBuiltIn: false, runsAsRoot: true, templateFields: ['image', 'packages', 'setupCommands', 'env', 'network', 'allowedSites', 'isolation', 'files', 'resources'] }
  const gpuIds = new Map<string, string[]>()
  const idOf = (h: Handle) => h.id ?? ''
  const paused = new Set<string>()
  let imageId = 'img-1'
  const owners = new Map<string, string>()

  return {
    kind: 'fake',
    capabilities,
    paused,
    owners,
    setImageId(id) {
      imageId = id
    },
    async pause(handle) {
      down()
      calls.push(`pause ${idOf(handle)}`)
      paused.add(idOf(handle))
    },
    async resume(handle) {
      down()
      calls.push(`resume ${idOf(handle)}`)
      paused.delete(idOf(handle))
    },
    async claim(id, handle, owner) {
      down()
      calls.push(`claim ${id} ${owner}`)
      const box = boxes.get(id)
      if (box) box.owner = owner
      owners.set(id, owner)
      return { ...handle, owner }
    },
    async currentImageId() {
      return imageId
    },
    snapshots,
    setSnapshotLevels(levels) {
      capabilities.snapshots = levels
    },
    failNextSnapshot(reason) {
      snapshotFailure = reason
    },
    async snapshot(id, _handle, _spec, opts) {
      down()
      calls.push(`snapshot ${id} ${opts.level}`)
      if (snapshotFailure !== undefined) {
        const reason = snapshotFailure
        snapshotFailure = undefined
        throw new Error(reason)
      }
      snapshots.set(opts.snapId, { sandboxId: id, level: opts.level, secret: 'tok' })
      return { handle: { fakeSnapshot: opts.snapId, 'secret.token': 'tok' }, sizeBytes: 1234 }
    },
    async restoreSnapshot(id, _handle, _spec, snap) {
      down()
      calls.push(`restoreSnapshot ${id} ${snap.id} ${snap.handle['secret.token'] ?? 'no-secret'}`)
      boxes.set(id, { owner: boxes.get(id)?.owner ?? '', running: true })
      return { id }
    },
    async createFromSnapshot(id, owner, _spec, _ctx, snap) {
      down()
      calls.push(`createFromSnapshot ${id} ${snap.id}`)
      boxes.set(id, { owner, running: true })
      return { id }
    },
    async deleteSnapshot(snap) {
      calls.push(`deleteSnapshot ${snap.id}`)
      snapshots.delete(snap.id)
    },
    calls,
    gpuIds,
    failNextStart(reason) {
      failure = reason
    },
    setAvailable(ok, reason = 'unavailable') {
      availability = ok ? { ok: true, version: 'fake' } : { ok: false, reason }
    },
    setVm(able) {
      vm = able
    },
    setRunsc(installed) {
      runsc = installed
    },
    forget(id) {
      boxes.delete(id)
    },
    adoptForeign(id, owner) {
      boxes.set(id, { owner, running: false })
    },
    setGpus(g) {
      gpus = g
    },
    setEndpoint(url) {
      baseUrl = url
    },
    setCreateDelay(ms) {
      createDelay = ms
    },
    failNextCreate(reason) {
      createFailure = reason
    },
    failConnections(message) {
      connection = message
    },
    async probe() {
      if (connection !== undefined) return { ok: false, reason: connection }
      return { ...availability, ...(availability.ok && runsc !== undefined ? { runsc } : {}), ...(availability.ok && vm !== undefined ? { vm } : {}), gpus }
    },
    async describeImage() {
      return { runtimes: { python: '3.11', node: '24' }, python_packages: ['pandas'], tools: ['git'] }
    },
    async create(id: string, owner: string, _spec: TemplateSpec, ctx) {
      down()
      calls.push(`create ${id}`)
      gpuIds.set(id, ctx.gpuIds)
      if (createDelay > 0) await new Promise((r) => setTimeout(r, createDelay))
      if (createFailure !== undefined) {
        const reason = createFailure
        createFailure = undefined
        throw new Error(reason)
      }
      boxes.set(id, { owner, running: true })
      owners.set(id, owner)
      return { id, imageId }
    },
    async start(id, _handle, _spec, ctx) {
      down()
      calls.push(`start ${id}`)
      gpuIds.set(id, ctx.gpuIds)
      await new Promise((r) => setTimeout(r, 5))
      if (failure !== undefined) {
        const reason = failure
        failure = undefined
        throw new Error(reason)
      }
      const box = boxes.get(id)
      if (!box) throw new Error(`no sandbox ${id}`)
      box.running = true
      return { ..._handle, id }
    },
    async stop(handle) {
      down()
      calls.push(`stop ${idOf(handle)}`)
      const box = boxes.get(idOf(handle))
      if (box) box.running = false
      paused.delete(idOf(handle))
    },
    async destroy(id, _handle, { keepWorkspace }) {
      down()
      calls.push(`destroy ${id} keep=${String(keepWorkspace)}`)
      boxes.delete(id)
      paused.delete(id)
    },
    async status(handle) {
      down()
      const box = boxes.get(idOf(handle))
      return box ? (box.running ? 'running' : 'stopped') : 'missing'
    },
    async envdEndpoint() {
      down()
      return { baseUrl }
    },
    async portConnect() {
      down()
      const u = new URL(baseUrl)
      return connect(Number(u.port), u.hostname)
    },
    async maintain(id) {
      calls.push(`maintain ${id}`)
    },
    async releaseOwner(owner) {
      calls.push(`releaseOwner ${owner}`)
    },
    async listManaged() {
      return [...boxes].map(([id, b]) => ({ id, owner: b.owner, handle: { id, ...(paused.has(id) ? { paused: 'true' } : {}) } }))
    },
  }
}
