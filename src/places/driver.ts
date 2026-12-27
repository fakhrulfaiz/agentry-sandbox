/**
 * What runs a sandbox: one Driver per kind of place (Docker, ...). A driver
 * makes the machine and gets envd reachable; the shared bootstrap
 * (`bootstrap.ts`) then provisions it the same way for every kind.
 */
import type { Layer } from '../backends/registry-files.ts'
import type { Duplex } from 'node:stream'
import type { ProxyLogLine } from '../backends/egress-proxy.ts'
import type { GpuInfo, Isolation, NetworkMode, ProgressUpdate, SnapshotLevel, TemplateSpec } from '../store/types.ts'

/**
 * A driver's record of one machine. Keys starting with `secret.` hold credentials (E2B's envd token): the
 * service keeps them sealed apart from the handle and gives them back to the driver on every call.
 */
export type Handle = Record<string, string>

/** What holds a sandbox: a container, one with gVisor's kernel in between, a virtual machine with a kernel of its own, or nothing (`host`). */
export type RunsIn = 'container' | 'gvisor' | 'vm' | 'host'

export interface Capabilities {
  persistent: boolean
  reset: boolean
  /** Reset can keep the workspace files (Docker keeps its volume; E2B kills the sandbox, so false). */
  keepFilesOnReset: boolean
  isolated: boolean
  /** What a sandbox runs in here when its template does not say. Null when only the provider knows. */
  runsIn: RunsIn | null
  network: boolean
  /** The network modes a template may ask for here (E2B has its own network settings: `open` and `off` only). */
  networkModes: NetworkMode[]
  /** The isolation levels a template may ask for here (`strong` is gVisor; `vm` a whole virtual machine; the probe says whether `runsc` and KVM are there). */
  isolation: Isolation[]
  resources: boolean
  gpu: boolean
  envdBuiltIn: boolean
  runsAsRoot: boolean
  templateFields: (keyof TemplateSpec)[]
  /**
   * The snapshot levels this place does natively. The service adds the generic `workspace` snapshot (through envd,
   * kept on the service host) for every place, so a driver lists only what it does itself. Absent: none.
   */
  snapshots?: SnapshotLevel[]
}

/** `hostKeyChanged` marks a remote host whose key no longer matches the pinned one (HTTP 409 `place_host_key_changed`). */
export type Availability = { ok: true; version: string; /** Docker places: whether gVisor (`runsc`) is installed on the host. */ runsc?: boolean; /** Docker places: whether whole virtual machines can run there; absent while it is not known. */ vm?: boolean; /** Its machine is turned off and starts when a sandbox there does. */ asleep?: true } | { ok: false; reason: string; hostKeyChanged?: true }

/** What an image ships, from its `org.agentry.*` labels. */
export interface ImageInfo {
  runtimes: Record<string, string>
  python_packages: string[]
  tools: string[]
}

export interface StartContext {
  /** Assigned GPU uuids, [] when none. */
  gpuIds: string[]
  /** Reports setup progress (create only; a driver ignores it when it has nothing to say). */
  progress?: (p: ProgressUpdate) => void
  /** The DSH runtime ref the bootstrap will install; a driver with a template cache needs it for the cache key (no ref, no cache). */
  runtimeRef?: string
}

/** A snapshot as a driver sees it: its id, level and its own handle (secret keys opened). */
export interface SnapshotRef {
  id: string
  level: SnapshotLevel
  handle: Handle
}

export interface Driver {
  kind: string
  capabilities: Capabilities
  /**
   * The Unix user the agent runs as, when it is an existing one (SSH machine: the login user).
   * The bootstrap then runs as this user instead of `agent`, creates no user or sudoers entry
   * and ignores `spec.packages`.
   */
  agentUser?: string
  /** Maps the `X-Envd-User` a caller asked for to the envd user (SSH machine: `agent` becomes the login user). */
  envdUser?(requested: string): string
  /** The workspace of a sandbox whose caller named none (absent: `/workspace`). */
  defaultWorkspace?(id: string): string
  /** Extra environment for envd's `/init` (SSH machine: `CUDA_VISIBLE_DEVICES` from `handle.gpuIds`). */
  envdEnv?(handle: Handle): Record<string, string>
  /** Why a template field is not supported here (appended to the 400 naming it). */
  fieldHints?: Partial<Record<keyof TemplateSpec, string>>
  /** Cheap reachability check (no image pulls, no containers). `gpus` are those already discovered. */
  probe(): Promise<Availability & { gpus?: GpuInfo[] }>
  /** Looks for GPUs (may run a container and pull an image), remembers and returns them. Run when a place is added, not per request. */
  discoverGpus?(): Promise<GpuInfo[]>
  /**
   * The DSH runtime for this place's own machine architecture; null when disabled. Read through the place's own daemon, as a
   * tar rooted at `dsh/`. With `layer`, `tar` is that layer of the runtime image as the registry has it (packed, rooted at `/`).
   */
  dshRuntime?(): Promise<{ arch: string; tar: () => Promise<Buffer>; layer?: () => Promise<Layer> } | null>
  /** Has an agent (`brains.ts`) ready on this place's machine for all its sandboxes; answers with its path in a sandbox. Absent: the place shares none. */
  prepareBrain?(id: string, version: string): Promise<string>
  /** What an image ships, when the driver can tell (`undefined` for an unknown or unlabelled image). Never throws. */
  describeImage?(image: string): Promise<ImageInfo | undefined>
  /** Machine made AND envd reachable; not provisioned. Cleans up after itself when it fails. */
  create(id: string, owner: string, spec: TemplateSpec, ctx: StartContext): Promise<Handle>
  /**
   * Saves the machine's provisioned base (agent user, packages, runtime) as a reusable image, when `create` found no
   * cached one for this template (`handle.cacheKey` set, `handle.cache === 'miss'`). Never throws; the bootstrap
   * waits for it so later steps cannot leak into the image.
   */
  commitCache?(handle: Handle): Promise<void>
  /**
   * Freezes a running machine in place, keeping its memory (Docker: `docker pause`). It stays running as far as `status`
   * is concerned; `resume` thaws it. Absent: the place cannot freeze, and the service skips the freeze.
   */
  pause?(handle: Handle): Promise<void>
  resume?(handle: Handle): Promise<void>
  /**
   * Gives a stopped machine made without an owner (a warm pool entry) to `owner`: moves it to the owner's network and
   * returns the updated handle. Absent: the place cannot pool.
   */
  claim?(id: string, handle: Handle, owner: string): Promise<Handle>
  /** The id of the image a reference points at now, to spot a pooled machine made from an older build. Undefined when unknown. */
  currentImageId?(image: string): Promise<string | undefined>
  /** Starts a stopped machine; envd reachable when it resolves. Returns the updated handle. */
  start(id: string, handle: Handle, spec: TemplateSpec, ctx: StartContext): Promise<Handle>
  stop(handle: Handle): Promise<void>
  /** Removes the machine; works from the id alone when the handle is empty (a create that failed half-way). */
  destroy(id: string, handle: Handle, opts: { keepWorkspace: boolean }): Promise<void>
  status(handle: Handle): Promise<'running' | 'stopped' | 'missing'>
  /** Where envd answers for a running sandbox. */
  envdEndpoint(handle: Handle): Promise<{ baseUrl: string; token?: string; /** Extra headers sent upstream on every envd request (never returned to clients). */ headers?: Record<string, string>; release?: () => void }>
  /** A byte stream to a TCP port inside a running sandbox (127.0.0.1 there), for the port preview. Absent: the place cannot preview ports (HTTP 501). Closing it ends the connection. */
  portConnect?(handle: Handle, port: number): Promise<Duplex>
  /** Every sandbox this driver manages, from its own labels (for reconciliation). */
  listManaged(): Promise<{ id: string; owner: string; handle: Handle }[]>
  /** What the egress proxy logged since `sinceMs` (epoch ms), for places that have one. Entries may repeat across calls; each has a unique `id`. */
  collectNetworkLog?(sinceMs: number): Promise<ProxyLogLine[]>
  /** Periodic upkeep of a running sandbox (Docker: re-apply its network rules). May return the handle as it now should be (Docker: with or without its proxy). */
  maintain?(id: string, handle: Handle, spec: TemplateSpec): Promise<Handle | void>
  /** Called about once a minute. `active`: a sandbox runs or is being made here. A place whose machine costs money may turn it off after a while without. */
  rest?(active: boolean): Promise<void>
  /** Frees what an owner held once their last sandbox is gone (Docker: their network). */
  releaseOwner?(owner: string): Promise<void>
  /** Takes a native snapshot of a sandbox (only for levels listed in `capabilities.snapshots`); returns where it is kept. */
  snapshot?(id: string, handle: Handle, spec: TemplateSpec, opts: { snapId: string; level: SnapshotLevel; name: string }): Promise<{ handle: Handle; sizeBytes?: number }>
  /** Puts a native snapshot back into its own sandbox on this place; returns the machine's new handle (running, envd reachable, like `create`). */
  restoreSnapshot?(id: string, handle: Handle, spec: TemplateSpec, snap: SnapshotRef, ctx: StartContext): Promise<Handle>
  /** Makes a new sandbox from a native snapshot (same place); returns its handle (running, envd reachable, like `create`). */
  createFromSnapshot?(id: string, owner: string, spec: TemplateSpec, ctx: StartContext, snap: SnapshotRef): Promise<Handle>
  /** Removes whatever the place keeps for a native snapshot (a volume, an image, a provider snapshot). */
  deleteSnapshot?(snap: SnapshotRef): Promise<void>
  /** SSH-style drivers: the host key fingerprint (`SHA256:...`) seen when connecting without a pinned key (admin "test connection"). */
  observedHostKey?(): string | undefined
  close?(): Promise<void>
}

/** A place answered with a condition that passes (rate limit, outage, no answer): the sandbox itself is fine (HTTP 503 `place_unavailable`). */
export class TransientPlaceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TransientPlaceError'
  }
}

/** A driver reached a host whose key differs from the pinned one (HTTP 409 `place_host_key_changed`). */
export class HostKeyChangedError extends Error {
  constructor(message = 'the host key changed') {
    super(message)
    this.name = 'HostKeyChangedError'
  }
}

/** Network placement and egress rules for sandboxes (Docker). */
export interface NetworkGuard {
  /** The network an owner's sandboxes join (created when missing). */
  networkFor(owner: string): Promise<string>
  /** (Re)applies egress rules for a running container; `network: false` blocks all egress. */
  applyFor(containerId: string, opts: { network: boolean; sites?: { sandboxId: string; allowed: string[] } }): Promise<{ proxy?: string } | undefined | void>
  /** What the egress proxy logged since `sinceMs`, when this guard has one. */
  collectLog?(sinceMs: number): Promise<ProxyLogLine[]>
  /** Removes a container's own rules (on stop and destroy). */
  releaseFor(containerId: string): Promise<void>
  /** Removes an owner's network once they have no sandboxes. */
  removeOwnerNetwork?(owner: string): Promise<void>
}

/** A guard that places sandboxes on Docker's default bridge and applies no rules (tests, egress off). */
export function createPassthroughNetworkGuard(): NetworkGuard {
  return {
    async networkFor() {
      return 'bridge'
    },
    async applyFor() {},
    async releaseFor() {},
  }
}
