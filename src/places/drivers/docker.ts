/**
 * The Docker driver: one hardened container per sandbox, running E2B's envd
 * (injected, so any image works), with the workspace on a named volume.
 * It places envd and gets it reachable; provisioning is the shared bootstrap.
 */
import { createHash } from 'node:crypto'
import { Duplex, PassThrough } from 'node:stream'
import Docker from 'dockerode'
import type { SandboxConfig } from '../../config.ts'
import { createEnvdClient } from '../../envd/client.ts'
import { connectThroughEnvd } from '../../envd/port.ts'
import { envdToken } from '../../envd/token.ts'
import { envdArchive, treeArchive } from '../../backends/envd-binary.ts'
import type { GpuInfo, SnapshotLevel, TemplateSpec } from '../../store/types.ts'
import { networkModeOf, NO_KVM_MESSAGE, runtimeFor } from '../../backends/network-mode.ts'
import { parseNvidiaSmi } from '../gpus.ts'
import { createEnsureImage, type EnsureImage } from '../images.ts'
import type { Driver, Handle, ImageInfo, NetworkGuard, StartContext } from '../driver.ts'
import { BRAINS_PATH, BRAINS_VOLUME, createBrains } from '../brains.ts'
import { createVmParts } from './docker-vm.ts'
import { cacheKey, cacheTag, CACHE_REPO, LABEL_BASE, LABEL_KEY, pruneList, type CacheImage } from '../template-cache.ts'

const ENVD_PORT = '49983/tcp'
const DEFAULT_WORKSPACE = '/workspace'
const workspaceOf = (spec: TemplateSpec) => spec.workspacePath ?? DEFAULT_WORKSPACE
/** Docker's default capability set minus NET_RAW: enough for sudo, package managers and chown. */
export const CAP_ADD = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'SETGID', 'SETUID', 'SETPCAP', 'NET_BIND_SERVICE', 'SYS_CHROOT', 'AUDIT_WRITE', 'MKNOD']

/** The variables that make a program use the egress proxy (curl, npm, pip and git read these; the desktop browser scripts do too). */
export function proxyEnv(url: string): Record<string, string> {
  return { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1' }
}

export const containerName = (id: string) => `agentry-sbx-${id}`
export const volumeName = (id: string) => `agentry-sbx-${id}-workspace`
/** The named volume holding an owner's browser profiles for one key: the same owner and key always give the same one. */
export const profileVolumeName = (owner: string, key: string) => `agentry-profile-${createHash('sha256').update(`${owner}:${key}`).digest('hex').slice(0, 16)}`
/** Where a profile volume is mounted inside the container. */
export const PROFILES_PATH = '/home/agent/.agentry-profiles'
export const snapshotVolumeName = (snapId: string) => `agentry-snap-${snapId}`
export const snapshotImageName = (snapId: string) => `agentry-snap:${snapId}`

/** Docker API calls give up after this; image pulls use a client without a timeout. */
const DOCKER_TIMEOUT_MS = 60_000
/** Every relayed request asks for the status; trust a recent `running` instead of inspecting over SSH each time. */
const STATUS_TTL_MS = 15_000

export function dockerClient(config: SandboxConfig, timeout: number | undefined = DOCKER_TIMEOUT_MS): Docker {
  const t = timeout === undefined ? {} : { timeout }
  const host = config.docker.host
  if (!host) return new Docker({ ...(config.docker.socketPath ? { socketPath: config.docker.socketPath } : {}), ...t })
  const url = new URL(host)
  if (url.protocol === 'unix:') return new Docker({ socketPath: url.pathname, ...t })
  return new Docker({ host: url.hostname, port: Number(url.port || 2375), protocol: url.protocol === 'https:' ? 'https' : 'http', ...t })
}

const isNotFound = (e: unknown) => (e as { statusCode?: number }).statusCode === 404
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** The DSH runtime tree from `config.dshRuntimeImage` as a tar, for the bootstrap to copy through envd (null when disabled). */
export function dockerDshRuntime(config: SandboxConfig, client: Docker = dockerClient(config), ensure?: EnsureImage): (() => Promise<Buffer>) | null {
  const image = config.dshRuntimeImage
  return image ? () => treeArchive(client, image, '/opt/agentry/dsh', ensure) : null
}

/** Variations on the Docker driver: another kind name, another way to reach the published envd port (SSH tunnel). */
export interface DockerDriverOptions {
  kind?: string
  /** Where envd answers given the container's published `127.0.0.1` port; default is that port directly. */
  reach?: (hostPort: number) => Promise<{ baseUrl: string; release?: () => void }>
  /** Makes an image present on this driver's daemon; default pulls through `puller`. Share it with the egress guard. */
  ensure?: EnsureImage
  /** Whether `discoverGpus` may run a container (false over a connection whose host key is not confirmed). */
  discovery?: boolean
}

export function createDockerDriver(config: SandboxConfig, network: NetworkGuard, client: Docker = dockerClient(config), puller: Docker = dockerClient(config, undefined), options: DockerDriverOptions = {}): Driver {

  const ensureImage = options.ensure ?? createEnsureImage(client, puller)

  const vm = createVmParts(config, client, puller, ensureImage)
  /** The answer of the last look for KVM; unknown until there is one. */
  let vmAble: boolean | undefined
  const lookForKvm = () => vm.able().then((yes) => (vmAble = yes))

  /** The GPUs found by `discoverGpus` (remembered, even when there are none: a probe runs a container). */
  let gpuCache: GpuInfo[] = []
  async function discoverGpus(): Promise<GpuInfo[]> {
    const info = await client.info()
    if (!Object.keys((info as { Runtimes?: Record<string, unknown> }).Runtimes ?? {}).includes('nvidia')) return (gpuCache = [])
    const image = config.defaultImage
    await ensureImage(image)
    const container = await client.createContainer({
      Image: image,
      Entrypoint: [],
      Cmd: ['nvidia-smi', '--query-gpu=index,uuid,name', '--format=csv,noheader'],
      Labels: { 'agentry.probe': 'true' },
      HostConfig: { AutoRemove: false, DeviceRequests: [{ Driver: 'nvidia', Count: -1, Capabilities: [['gpu', 'utility']] }] },
    })
    try {
      await container.start()
      await container.wait()
      const logs = await container.logs({ stdout: true, stderr: false })
      // Docker multiplexes stdout in 8-byte framed chunks; strip the frames.
      gpuCache = parseNvidiaSmi(demux(Buffer.isBuffer(logs) ? logs : Buffer.from(logs as unknown as string)))
    } finally {
      await container.remove({ force: true }).catch(() => {})
    }
    return gpuCache
  }

  /** One resolved endpoint per container: callers of `envdEndpoint` share it (and its SSH tunnel) until the machine goes away. */
  type ResolvedEndpoint = { baseUrl: string; close?: () => void }
  const endpoints = new Map<string, Promise<ResolvedEndpoint>>()
  const runningUntil = new Map<string, number>()

  async function resolveEndpoint(handle: Handle): Promise<ResolvedEndpoint> {
    const info = await client.getContainer(handle.containerId!).inspect()
    if (config.envdReach === 'loopback') {
      const port = info.NetworkSettings.Ports?.[ENVD_PORT]?.find((b) => b.HostIp === '127.0.0.1')?.HostPort
      if (!port) throw new Error('envd port is not published on 127.0.0.1')
      if (!options.reach) return { baseUrl: `http://127.0.0.1:${port}` }
      const reached = await options.reach(Number(port))
      return { baseUrl: reached.baseUrl, ...(reached.release ? { close: reached.release } : {}) }
    }
    const ip = info.NetworkSettings.Networks?.[handle.network ?? '']?.IPAddress
    if (!ip) throw new Error('sandbox has no container IP')
    return { baseUrl: `http://${ip}:49983` }
  }

  async function envdEndpoint(handle: Handle): Promise<{ baseUrl: string; release?: () => void }> {
    const id = handle.containerId!
    let pending = endpoints.get(id)
    if (!pending) {
      pending = resolveEndpoint(handle)
      endpoints.set(id, pending)
      // A failed resolution must not stay cached: the next call may find a restarted container.
      void pending.catch(() => { if (endpoints.get(id) === pending) endpoints.delete(id) })
    }
    const { baseUrl } = await pending
    // No per-request `release`: the endpoint (and a tunneled reach) belongs to the container, not the caller.
    return { baseUrl }
  }

  /**
   * A connection to `127.0.0.1:<port>` inside the container, carried over a Docker exec (so it works whatever the host's
   * network, over SSH too, and also reaches servers bound to loopback only). The exec runs bash's `/dev/tcp`.
   */
  async function portConnect(handle: Handle, port: number): Promise<Duplex> {
    // An exec would run beside the machine, not in it.
    if (handle.vm) return connectThroughEnvd(createEnvdClient({ ...(await envdEndpoint(handle)), accessToken: envdToken(config.secret, handle.vm) }), 'agent', port)
    const container = client.getContainer(handle.containerId!)
    const script = `exec 3<>/dev/tcp/127.0.0.1/${String(Math.trunc(port))} || exit 111; exec 4<&0; cat <&4 >&3 & cat <&3; kill $! 2>/dev/null; exit 0`
    const exec = await container.exec({ Cmd: ['bash', '-c', script], AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: false })
    const raw = await exec.start({ hijack: true, stdin: true })
    const out = new PassThrough()
    const err = new PassThrough()
    client.modem.demuxStream(raw, out, err)
    raw.on('end', () => out.end())
    raw.on('error', (e: Error) => out.destroy(e))
    err.resume()
    const duplex = new Duplex({
      allowHalfOpen: false,
      read() { out.resume() },
      write(chunk, _enc, cb) { raw.write(chunk, cb) },
      final(cb) { raw.end(); cb() },
      destroy(e, cb) { raw.destroy(); out.destroy(); cb(e) },
    })
    out.on('data', (c: Buffer) => { if (!duplex.push(c)) out.pause() })
    out.on('end', () => duplex.push(null))
    out.on('error', (e) => duplex.destroy(e))
    return duplex
  }

  /** What the network guard is told about a sandbox: whether it may go out at all, and for "only these sites" the list. */
  function netOpts(id: string, spec: TemplateSpec) {
    const mode = networkModeOf(spec)
    return { network: mode !== 'off', ...(mode === 'sites' ? { sites: { sandboxId: id, allowed: spec.allowedSites ?? [] } } : {}) }
  }

  /** Ends a container's shared reach when the machine is stopped, removed or replaced. */
  function forgetEndpoint(containerId: string | undefined): void {
    if (!containerId) return
    runningUntil.delete(containerId)
    const pending = endpoints.get(containerId)
    if (!pending) return
    endpoints.delete(containerId)
    void pending.then((ep) => ep.close?.(), () => {})
  }

  async function waitHealthy(handle: Handle): Promise<void> {
    const deadline = Date.now() + config.startTimeoutMs
    let last = 'not started'
    for (;;) {
      try {
        const { baseUrl, release } = await envdEndpoint(handle)
        try {
          if (await createEnvdClient({ baseUrl, accessToken: '' }).health(AbortSignal.timeout(2_000))) return
        } finally {
          release?.()
        }
        last = 'health check failed'
      } catch (e) {
        last = (e as Error).message
      }
      if (Date.now() >= deadline) throw new Error(`envd did not become healthy within ${String(config.startTimeoutMs)} ms (${last})`)
      await sleep(250)
    }
  }

  /**
   * Starts the container, applies its network rules and waits for envd. Until
   * `/init` envd accepts any caller, so a boot that fails must not leave the
   * container running: `start` stops it and `create` removes it.
   */
  async function boot(id: string, handle: Handle, spec: TemplateSpec): Promise<Handle> {
    const container = client.getContainer(handle.containerId!)
    if (!(await container.inspect()).State.Running) await container.start()
    const { proxy: _old, ...rest } = handle
    const applied = await network.applyFor(handle.containerId!, netOpts(id, spec))
    // A sandbox on "only these sites" remembers where its proxy is: the bootstrap hands it to every process as HTTP(S)_PROXY.
    const next = applied && applied.proxy ? { ...rest, proxy: applied.proxy } : rest
    await waitHealthy(next)
    return next
  }

  /**
   * A stopped container does not keep its owner's network in use, so the network can be removed meanwhile
   * (`docker network prune`, another service on this Docker). Docker remembers it by id and then refuses to start:
   * puts the container on the owner's network as it is now.
   */
  async function onLiveNetwork(info: Docker.ContainerInspectInfo, handle: Handle): Promise<Handle> {
    const [name, attached] = Object.entries(info.NetworkSettings?.Networks ?? {})[0] ?? []
    if (!name || !attached?.NetworkID) return handle
    try {
      await client.getNetwork(attached.NetworkID).inspect()
      return handle
    } catch (e) {
      if (!isNotFound(e)) throw e
    }
    const owner = handle.owner ?? info.Config.Labels['agentry.sandbox.owner'] ?? ''
    const net = await network.networkFor(owner)
    await client.getNetwork(name).disconnect({ Container: info.Id, Force: true }).catch((e: unknown) => { if (!isNotFound(e)) throw e })
    await client.getNetwork(net).connect({ Container: info.Id })
    return { ...handle, network: net }
  }

  async function stopContainer(containerId: string): Promise<void> {
    try {
      // A frozen container cannot act on the stop signal.
      if ((await client.getContainer(containerId).inspect()).State?.Paused) await client.getContainer(containerId).unpause()
    } catch (e) {
      if (!isNotFound(e)) throw e
    }
    try {
      await client.getContainer(containerId).stop({ t: 10 })
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode
      if (code !== 304 && code !== 404) throw e
    }
    await network.releaseFor(containerId).catch(() => {})
  }

  /** Removes a container (by id or name) with its rules, and the volume when given. */
  async function removeAll(container: string, volume: string | undefined): Promise<void> {
    let fullId: string | undefined
    try {
      fullId = (await client.getContainer(container).inspect()).Id
    } catch (e) {
      if (!isNotFound(e)) throw e
    }
    if (fullId) {
      await network.releaseFor(fullId).catch(() => {})
      await client.getContainer(fullId).remove({ force: true, v: true }).catch((e: unknown) => { if (!isNotFound(e)) throw e })
    }
    if (volume) await client.getVolume(volume).remove().catch((e: unknown) => { if (!isNotFound(e)) throw e })
  }


  // ---- template image cache ----

  const cacheLog = (msg: string, e?: unknown) => console.log(`[agentry-sandbox] template cache: ${msg}${e === undefined ? '' : ` (${(e as Error).message ?? String(e)})`}`)
  /** When each cache image was last used by this process; images not seen yet count from their creation time. */
  const cacheUsed = new Map<string, number>()
  const committing = new Set<string>()
  const imageExists = async (ref: string): Promise<boolean> => {
    try {
      await client.getImage(ref).inspect()
      return true
    } catch (e) {
      if (isNotFound(e)) return false
      throw e
    }
  }

  /** The cache key for a create and whether its image exists; undefined when the cache is off or cannot be consulted (never fails a create). */
  async function cacheLookup(spec: TemplateSpec, ctx: StartContext | undefined): Promise<{ key: string; base: string; hit: boolean } | undefined> {
    if (!config.templateCache || !ctx?.runtimeRef || spec.isolation === 'vm') return undefined
    try {
      const base = (await client.getImage(spec.image ?? config.defaultImage).inspect()).Id
      const arch = ((await client.version()) as { Arch?: string }).Arch ?? ''
      const key = cacheKey({ baseImage: base, packages: spec.packages, runtimeRef: `${ctx.runtimeRef}@${arch}` })
      return { key, base, hit: await imageExists(cacheTag(key)) }
    } catch (e) {
      cacheLog('lookup failed, creating without it', e)
      return undefined
    }
  }

  /** Removes cache images beyond the newest `templateCacheMax`; an image a container still uses is refused by Docker and stays. */
  async function pruneCache(): Promise<void> {
    const listed = await client.listImages({ filters: { label: [LABEL_KEY] } })
    const images: (CacheImage & { tag: string })[] = listed.flatMap((i) => {
      const tag = (i.RepoTags ?? []).find((t) => t.startsWith(`${CACHE_REPO}:`))
      return tag ? [{ id: i.Id, tag, usedAt: cacheUsed.get(i.Id) ?? i.Created * 1000 }] : []
    })
    for (const old of pruneList(images, config.templateCacheMax) as (CacheImage & { tag: string })[]) {
      await client.getImage(old.tag).remove().then(
        () => cacheUsed.delete(old.id),
        (e: unknown) => {
          if (isNotFound(e) || (e as { statusCode?: number }).statusCode === 409) return
          throw e
        },
      )
    }
  }

  async function commitCache(handle: Handle): Promise<void> {
    const key = handle.cacheKey
    if (!key || handle.cache !== 'miss' || !handle.containerId || committing.has(key)) return
    committing.add(key)
    try {
      const tag = cacheTag(key)
      if (await imageExists(tag)) return
      // Container labels are copied into a commit: blank the sandbox and owner ones so the image names nobody.
      await puller.getContainer(handle.containerId).commit({
        repo: CACHE_REPO,
        tag: tag.slice(CACHE_REPO.length + 1),
        comment: 'agentry template cache',
        pause: true,
        changes: [`LABEL ${LABEL_KEY}=${key}`, `LABEL ${LABEL_BASE}=${handle.cacheBase ?? ''}`, 'LABEL agentry.managed=""', 'LABEL agentry.sandbox.id=""', 'LABEL agentry.sandbox.owner=""'],
      })
      await pruneCache().catch((e: unknown) => cacheLog('prune failed', e))
    } catch (e) {
      cacheLog('commit failed, the sandbox is unaffected', e)
    } finally {
      committing.delete(key)
    }
  }

  const brains = createBrains({ client, image: config.defaultImage, ensure: ensureImage, logs: demux })

  const labels = (id: string, owner: string) => ({ 'agentry.managed': 'true', 'agentry.sandbox.id': id, 'agentry.sandbox.owner': owner })

  /** Creates and boots the container on `volume`. A failure removes the container (and the volume when `ownsVolume`). */
  async function makeContainer(id: string, owner: string, spec: TemplateSpec, gpuIds: string[], volume: string, ownsVolume: boolean, provisioned = 'false', recreated = false, ctx?: StartContext): Promise<Handle> {
    const image = spec.image ?? config.defaultImage
    const progress = ctx?.progress
    const asVm = spec.isolation === 'vm'
    if (asVm && !(await lookForKvm())) throw new Error(NO_KVM_MESSAGE)
    if (progress && !(await imageExists(image).catch(() => true))) progress({ stage: 'pulling_image' })
    await ensureImage(image)
    const disk = asVm ? await vm.systemDisk(image, () => progress?.({ stage: 'making_disk' })) : undefined
    progress?.({ stage: 'starting' })
    const cache = await cacheLookup(spec, ctx)
    const net = await network.networkFor(owner)
    const profileVolume = spec.profileKey ? profileVolumeName(owner, spec.profileKey) : undefined
    if (profileVolume) await client.createVolume({ Name: profileVolume, Labels: { 'agentry.profile': 'true', 'agentry.sandbox.owner': owner } })
    const imageId = (await client.getImage(image).inspect().catch(() => undefined))?.Id
    const cpus = spec.resources?.cpus ?? config.resources.cpus
    const memory = spec.resources?.memoryMb ? spec.resources.memoryMb * 1024 * 1024 : config.resources.memoryBytes
    const published = config.envdReach === 'loopback' ? { PortBindings: { [ENVD_PORT]: [{ HostIp: '127.0.0.1', HostPort: '' }] } } : {}
    const createMachine = (from: string) => {
      const m = vm.container({ disk: from, files: volume, workspace: workspaceOf(spec), cpus, memory })
      return client.createContainer({ ...m, name: containerName(id), Labels: { ...labels(id, owner), 'agentry.sandbox.vm': 'true' }, ExposedPorts: { [ENVD_PORT]: {} }, HostConfig: { ...m.HostConfig, NetworkMode: net, ...published } })
    }
    const createFrom = (from: string) => client.createContainer({
      name: containerName(id),
      Image: from,
      Entrypoint: ['/opt/agentry/envd', '--isnotfc', '--no-cgroups', '--port', '49983'],
      Cmd: [],
      User: 'root',
      WorkingDir: workspaceOf(spec),
      Labels: labels(id, owner),
      ExposedPorts: { [ENVD_PORT]: {} },
      HostConfig: {
        Init: true,
        Privileged: false,
        CapDrop: ['ALL'],
        CapAdd: CAP_ADD,
        PidsLimit: config.resources.pids,
        NanoCpus: Math.round(cpus * 1e9),
        Memory: memory,
        Runtime: runtimeFor(spec, config.runtime),
        NetworkMode: net,
        Mounts: [{ Type: 'volume', Source: volume, Target: workspaceOf(spec) }, ...(profileVolume ? [{ Type: 'volume' as const, Source: profileVolume, Target: PROFILES_PATH }] : []), { Type: 'volume' as const, Source: BRAINS_VOLUME, Target: BRAINS_PATH, ReadOnly: true }],
        ...(gpuIds.length > 0 ? { DeviceRequests: [{ Driver: 'nvidia', DeviceIDs: gpuIds, Capabilities: [['gpu', 'utility', 'compute']] }] } : {}),
        ...published,
      },
    })
    let hit = cache?.hit === true
    let container
    if (hit) {
      try {
        container = await createFrom(cacheTag(cache!.key))
        cacheUsed.set((await client.getImage(cacheTag(cache!.key)).inspect()).Id, Date.now())
      } catch (e) {
        // Pruned between the lookup and now: build the base the long way.
        cacheLog('cached image vanished, creating from the base image', e)
        hit = false
      }
    }
    container ??= await (disk ? createMachine(disk) : createFrom(image))
    const cacheHandle: Handle = cache ? { cacheKey: cache.key, cacheBase: cache.base, cache: hit ? 'hit' : 'miss' } : {}
    try {
      if (!disk) await container.putArchive(await envdArchive(client, config.envdImage, ensureImage), { path: '/' })
      return await boot(id, { ...(disk ? { vm: id } : {}), containerId: container.id, volume, network: net, provisioned, ...(imageId ? { imageId } : {}), ...cacheHandle, ...(recreated ? { recreated: 'true' } : {}) }, spec)
    } catch (e) {
      // Fail closed: nothing half-made stays behind, running or not.
      await removeAll(container.id, ownsVolume ? volume : undefined).catch(() => {})
      throw e
    }
  }

  // ---- snapshots (native: a volume copy, and a committed image for `disk`) ----

  /** Copies one volume's files onto another with a short-lived helper container (no network, no extra privileges), emptying the target first when `clear`. */
  async function copyVolume(image: string, from: string, to: string, clear: boolean, owner: string): Promise<void> {
    await ensureImage(image)
    const helper = await client.createContainer({
      Image: image,
      Entrypoint: ['/bin/sh', '-c'],
      Cmd: [`${clear ? 'find /to -mindepth 1 -delete && ' : ''}cp -a /from/. /to/`],
      User: 'root',
      Labels: { 'agentry.helper': 'snapshot-copy', 'agentry.sandbox.owner': owner },
      NetworkDisabled: true,
      HostConfig: {
        Privileged: false,
        CapDrop: ['ALL'],
        CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'MKNOD'],
        NetworkMode: 'none',
        Memory: 512 * 1024 * 1024,
        PidsLimit: 64,
        Runtime: config.runtime,
        Mounts: [
          { Type: 'volume', Source: from, Target: '/from', ReadOnly: true },
          { Type: 'volume', Source: to, Target: '/to' },
        ],
      },
    })
    try {
      await helper.start()
      const done = await helper.wait()
      if (done.StatusCode !== 0) {
        const log = demux(await helper.logs({ stdout: true, stderr: true })).trim().slice(-300)
        throw new Error(`copying the workspace volume failed (exit ${String(done.StatusCode)})${log ? `: ${log}` : ''}`)
      }
    } finally {
      await helper.remove({ force: true }).catch(() => {})
    }
  }

  const imageOf = (spec: TemplateSpec) => spec.image ?? config.defaultImage
  const sizeOfVolume = async (volume: string): Promise<number | undefined> => {
    try {
      const v = (await client.getVolume(volume).inspect()) as { UsageData?: { Size?: number } }
      const size = v.UsageData?.Size
      return typeof size === 'number' && size >= 0 ? size : undefined
    } catch {
      return undefined
    }
  }

  async function dropSnapshotParts(handle: Handle): Promise<void> {
    if (handle.image) await client.getImage(handle.image).remove({ force: true }).catch((e: unknown) => { if (!isNotFound(e)) throw e })
    if (handle.volume) await client.getVolume(handle.volume).remove().catch((e: unknown) => { if (!isNotFound(e)) throw e })
  }

  return {
    kind: options.kind ?? 'docker',
    capabilities: { snapshots: ['workspace', 'disk'] satisfies SnapshotLevel[], persistent: true, reset: true, keepFilesOnReset: true, isolated: true, runsIn: config.runtime === 'runsc' ? 'gvisor' : 'container', network: true, networkModes: ['open', 'sites', 'off'], isolation: ['standard', 'strong', 'vm'], resources: true, gpu: true, envdBuiltIn: false, runsAsRoot: true, templateFields: ['image', 'packages', 'setupCommands', 'env', 'network', 'allowedSites', 'isolation', 'files', 'resources'] },

    envdEnv: (handle) => (handle.proxy ? proxyEnv(handle.proxy) : {}),

    async collectNetworkLog(sinceMs) {
      return (await network.collectLog?.(sinceMs)) ?? []
    },

    async probe() {
      try {
        const v = await client.version()
        // gVisor is installed when the daemon lists the `runsc` runtime.
        const runtimes = Object.keys(((await client.info().catch(() => ({}))) as { Runtimes?: Record<string, unknown> }).Runtimes ?? {})
        // Looking for KVM runs a container, so it goes on by itself and the next probe has the answer.
        if (options.discovery !== false) void lookForKvm().catch(() => {})
        return { ok: true as const, version: v.Version, gpus: gpuCache, runsc: runtimes.includes('runsc'), ...(vmAble === undefined ? {} : { vm: vmAble }) }
      } catch (e) {
        return { ok: false as const, reason: `Docker is not reachable: ${(e as Error).message}` }
      }
    },

    async discoverGpus() {
      if (options.discovery === false) return []
      await lookForKvm().catch(() => {})
      return discoverGpus().catch(() => [] as GpuInfo[])
    },

    async dshRuntime() {
      const image = config.dshRuntimeImage
      if (!image) return null
      const arch = ((await client.version()) as { Arch?: string }).Arch ?? ''
      return { arch, tar: () => treeArchive(client, image, '/opt/agentry/dsh', ensureImage) }
    },

    prepareBrain: (id, version) => brains.prepare(id, version),

    async describeImage(image) {
      try {
        const labels = (await client.getImage(image).inspect()).Config?.Labels ?? {}
        return imageInfoFromLabels(labels)
      } catch {
        return undefined
      }
    },

    async create(id, owner, spec, ctx) {
      const volume = volumeName(id)
      await client.createVolume({ Name: volume, Labels: labels(id, owner) })
      return makeContainer(id, owner, spec, ctx.gpuIds, volume, true, 'false', false, ctx)
    },

    commitCache,

    async snapshot(id, handle, spec, { snapId, level }) {
      const volume = snapshotVolumeName(snapId)
      const owner = handle.owner ?? (await client.getContainer(handle.containerId!).inspect()).Config.Labels['agentry.sandbox.owner'] ?? ''
      const out: Handle = { volume }
      try {
        await client.createVolume({ Name: volume, Labels: { 'agentry.snapshot.id': snapId, 'agentry.sandbox.owner': owner } })
        if (level === 'disk') {
          // `pause` keeps the files consistent during the commit; container labels are copied into a commit, so the sandbox and owner ones are blanked.
          const [repo, tag] = snapshotImageName(snapId).split(':') as [string, string]
          await puller.getContainer(handle.containerId!).commit({
            repo,
            tag,
            comment: 'agentry snapshot',
            pause: true,
            changes: [`LABEL agentry.snapshot.id=${snapId}`, 'LABEL agentry.managed=""', 'LABEL agentry.sandbox.id=""', 'LABEL agentry.sandbox.owner=""'],
          })
          out.image = snapshotImageName(snapId)
        }
        await copyVolume(out.image ?? imageOf(spec), handle.volume ?? volumeName(id), volume, false, owner)
      } catch (e) {
        await dropSnapshotParts(out).catch(() => {})
        throw e
      }
      const size = await sizeOfVolume(volume)
      return { handle: out, ...(size !== undefined ? { sizeBytes: size } : {}) }
    },

    async restoreSnapshot(id, handle, spec, snap, ctx) {
      const info = await client.getContainer(handle.containerId!).inspect().catch((e: unknown) => { if (isNotFound(e)) return undefined; throw e })
      const owner = handle.owner ?? info?.Config.Labels['agentry.sandbox.owner'] ?? ''
      const volume = handle.volume ?? volumeName(id)
      await removeAll(handle.containerId ?? containerName(id), undefined)
      forgetEndpoint(handle.containerId)
      const image = snap.handle.image ?? imageOf(spec)
      await copyVolume(image, snap.handle.volume!, volume, true, owner)
      // A disk snapshot comes back as its image (already provisioned); a workspace one on the template's image with the files put back.
      return makeContainer(id, owner, snap.handle.image ? { ...spec, image: snap.handle.image } : spec, ctx.gpuIds, volume, false, snap.handle.image ? 'true' : 'false', true, { gpuIds: ctx.gpuIds, ...(ctx.progress ? { progress: ctx.progress } : {}) })
    },

    async createFromSnapshot(id, owner, spec, ctx, snap) {
      const volume = volumeName(id)
      await client.createVolume({ Name: volume, Labels: labels(id, owner) })
      try {
        await copyVolume(snap.handle.image ?? imageOf(spec), snap.handle.volume!, volume, false, owner)
        return await makeContainer(id, owner, snap.handle.image ? { ...spec, image: snap.handle.image } : spec, ctx.gpuIds, volume, true, snap.handle.image ? 'true' : 'false', false, { gpuIds: ctx.gpuIds, ...(ctx.progress ? { progress: ctx.progress } : {}) })
      } catch (e) {
        await client.getVolume(volume).remove().catch(() => {})
        throw e
      }
    },

    async deleteSnapshot(snap) {
      await dropSnapshotParts(snap.handle)
    },

    async start(id, handle, spec, ctx) {
      try {
        const info = await client.getContainer(handle.containerId!).inspect()
        const current = (info.HostConfig.DeviceRequests ?? []).flatMap((d) => d.DeviceIDs ?? []).sort()
        const wanted = [...ctx.gpuIds].sort()
        const runtime = (info.HostConfig.Runtime || 'runc') === 'runsc' ? 'runsc' : 'runc'
        if (current.join(',') !== wanted.join(',') || runtime !== runtimeFor(spec, config.runtime)) {
          // Devices and the runtime are fixed at container create: recreate on the same volume (the workspace survives).
          const owner = handle.owner ?? info.Config.Labels['agentry.sandbox.owner'] ?? ''
          await removeAll(handle.containerId!, undefined)
          return await makeContainer(id, owner, spec, ctx.gpuIds, handle.volume ?? volumeName(id), false, 'false', true)
        }
        return await boot(id, info.State.Running ? handle : await onLiveNetwork(info, handle), spec)
      } catch (e) {
        await stopContainer(handle.containerId!).catch(() => {})
        throw e
      }
    },

    async pause(handle) {
      await client.getContainer(handle.containerId!).pause()
    },

    async resume(handle) {
      try {
        await client.getContainer(handle.containerId!).unpause()
      } catch (e) {
        // 409: not paused (already thawed).
        if ((e as { statusCode?: number }).statusCode !== 409) throw e
      }
    },

    async claim(_id, handle, owner) {
      const to = await network.networkFor(owner)
      if (handle.network !== to) {
        if (handle.network) await client.getNetwork(handle.network).disconnect({ Container: handle.containerId!, Force: true }).catch((e: unknown) => { if (!isNotFound(e)) throw e })
        await client.getNetwork(to).connect({ Container: handle.containerId! })
      }
      return { ...handle, network: to, owner }
    },

    async currentImageId(image) {
      return (await client.getImage(image).inspect().catch(() => undefined))?.Id
    },

    async stop(handle) {
      try {
        await stopContainer(handle.containerId!)
      } finally {
        forgetEndpoint(handle.containerId)
      }
    },

    async destroy(id, handle, { keepWorkspace }) {
      const container = handle.containerId ?? containerName(id)
      try {
        await removeAll(container, keepWorkspace ? undefined : (handle.volume ?? volumeName(id)))
      } finally {
        forgetEndpoint(container)
      }
    },

    async maintain(id, handle, spec) {
      if (!handle.containerId) return
      const applied = await network.applyFor(handle.containerId, netOpts(id, spec))
      const { proxy: _old, ...rest } = handle
      return applied && applied.proxy ? { ...rest, proxy: applied.proxy } : rest
    },

    async releaseOwner(owner) {
      await network.removeOwnerNetwork?.(owner)
    },

    async close() {
      for (const id of [...endpoints.keys()]) forgetEndpoint(id)
    },

    async status(handle) {
      const id = handle.containerId ?? ''
      if ((runningUntil.get(id) ?? 0) > Date.now()) return 'running'
      try {
        const running: boolean = (await client.getContainer(id).inspect()).State.Running
        if (running) runningUntil.set(id, Date.now() + STATUS_TTL_MS)
        else runningUntil.delete(id)
        return running ? 'running' : 'stopped'
      } catch (e) {
        if (isNotFound(e)) {
          runningUntil.delete(id)
          return 'missing'
        }
        throw e
      }
    },

    envdEndpoint,
    portConnect,

    async listManaged() {
      const list = await client.listContainers({ all: true, filters: { label: ['agentry.managed=true'] } })
      return list.map((c) => ({
        id: c.Labels['agentry.sandbox.id'] ?? '',
        owner: c.Labels['agentry.sandbox.owner'] ?? '',
        // The network a pool entry was moved to is not its label-time `NetworkMode`: read the one it is on now.
        handle: { containerId: c.Id, volume: volumeName(c.Labels['agentry.sandbox.id'] ?? ''), network: Object.keys(c.NetworkSettings?.Networks ?? {})[0] ?? c.HostConfig?.NetworkMode ?? '', provisioned: 'true', ...(c.Labels['agentry.sandbox.vm'] ? { vm: c.Labels['agentry.sandbox.id'] ?? '' } : {}), ...(c.State === 'paused' ? { paused: 'true' } : {}) },
      }))
    },
  }
}

/** `org.agentry.*` image labels as `ImageInfo`; `undefined` when the image has none. */
export function imageInfoFromLabels(labels: Record<string, string>): ImageInfo | undefined {
  const words = (v: string | undefined) => (v ?? '').split(/\s+/u).filter(Boolean)
  let runtimes: Record<string, string> = {}
  try {
    const parsed = JSON.parse(labels['org.agentry.runtimes'] ?? '{}') as unknown
    if (parsed && typeof parsed === 'object') runtimes = Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === 'string')) as Record<string, string>
  } catch {
    runtimes = {}
  }
  const info = { runtimes, python_packages: words(labels['org.agentry.python-packages']), tools: words(labels['org.agentry.tools']) }
  return Object.keys(info.runtimes).length + info.python_packages.length + info.tools.length > 0 ? info : undefined
}

/** Strips Docker's 8-byte stream frames from container logs (a TTY-less container's output). */
function demux(buf: Buffer): string {
  const parts: Buffer[] = []
  let i = 0
  while (i + 8 <= buf.length && buf[i]! <= 2 && buf[i + 1] === 0) {
    const len = buf.readUInt32BE(i + 4)
    parts.push(buf.subarray(i + 8, i + 8 + len))
    i += 8 + len
  }
  return i === 0 ? buf.toString('utf8') : Buffer.concat(parts).toString('utf8')
}
