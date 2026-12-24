/** Records the service keeps, and the store contract both backends implement. */

export type NetworkMode = 'open' | 'sites' | 'off'
export type Isolation = 'standard' | 'strong' | 'vm'

export type SandboxState = 'provisioning' | 'running' | 'stopped' | 'failed' | 'deleting'

export interface TemplateSpec {
  image?: string
  packages?: string[]
  setupCommands?: string[]
  env?: Record<string, string>
  /**
   * `open` (default): the public internet directly. `sites`: only through the egress proxy, to `allowedSites`.
   * `off`: no egress at all. Older stored templates hold a boolean (true is `open`, false is `off`): read it with `networkModeOf`.
   */
  network?: NetworkMode | boolean
  /** The hosts a `sites` sandbox may reach: `host`, `*.host`, optional `:port` (default 80 and 443). */
  allowedSites?: string[]
  /** `vm` is a whole virtual machine with its own kernel (needs KVM). `strong` runs the container under gVisor (`runsc`); `standard` under `runc`. Absent: the service's default runtime. */
  isolation?: Isolation
  files?: { path: string; content: string }[]
  resources?: Partial<{ cpus: number; memoryMb: number }>
  /** Where the workspace is mounted inside the sandbox (set per sandbox at create; default /workspace). */
  workspacePath?: string
  /** Names a browser-profile volume kept per owner (Docker places mount it at /home/agent/.agentry-profiles; other places ignore it). Set per sandbox at create. */
  profileKey?: string
  /** Id of the place to run in (default place when absent). */
  place?: string
  /** GPUs to give the sandbox: a count, or every GPU of the place. */
  gpus?: number | 'all'
}

/** Where a provisioning sandbox is in its setup. `step`, `steps` and `detail` are set for `running_setup` only. */
export type ProgressStage = 'starting_machine' | 'pulling_image' | 'making_disk' | 'starting' | 'preparing' | 'installing_packages' | 'copying_runtime' | 'writing_files' | 'running_setup' | 'finishing'

export interface ProgressUpdate {
  stage: ProgressStage
  step?: number
  steps?: number
  /** The setup command, cut to 120 characters (never env values). */
  detail?: string
}

export interface Progress extends ProgressUpdate {
  /** Epoch milliseconds. */
  updatedAt: number
}

/** One request the egress proxy saw for a `sites` sandbox. No paths, bodies or headers. */
export interface NetworkLogEntry {
  /** Epoch milliseconds. */
  at: number
  sandboxId: string
  host: string
  port: number
  allowed: boolean
  bytesIn: number
  bytesOut: number
}

export interface SandboxRecord {
  id: string
  owner: string
  name: string
  backend: string
  /** Snapshot of the template the sandbox was made from. */
  template: TemplateSpec
  templateId: string | null
  state: SandboxState
  /** Backend handle (container id, volume, network…). */
  handle: Record<string, string>
  /** Sealed (encrypted) backend secrets for this sandbox. */
  handleSecrets: string | null
  error: string | null
  /** Set while `state` is `provisioning`; null otherwise. */
  progress: Progress | null
  /** Epoch milliseconds. */
  createdAt: number
  startedAt: number | null
  lastUsedAt: number | null
  /** The idle sweep neither freezes nor stops it. Absent: false. */
  keepRunning?: boolean
}

export interface TemplateRecord {
  id: string
  owner: string
  name: string
  spec: TemplateSpec
  createdAt: number
  updatedAt: number
}

export interface GpuInfo {
  index: number
  uuid: string
  name: string
}

export interface PlaceRecord {
  id: string
  name: string
  kind: string
  config: Record<string, unknown>
  /** Sealed (encrypted) credentials. */
  secrets: string | null
  enabled: boolean
  isDefault: boolean
  maxRunning: number | null
  gpus: GpuInfo[] | null
  createdAt: number
  updatedAt: number
}

export type PlacePatch = Partial<Omit<PlaceRecord, 'id' | 'createdAt'>>

export type SnapshotLevel = 'workspace' | 'disk' | 'memory'
export type SnapshotState = 'saving' | 'ready' | 'failed'

/** A saved copy of a sandbox at one moment; kept after the sandbox is deleted. */
export interface SnapshotRecord {
  id: string
  owner: string
  /** The sandbox it was taken from (kept after that sandbox is deleted). */
  sandboxId: string
  /** Id of the place the bytes live on, or `service` for the generic store (a file on the service host). */
  place: string
  level: SnapshotLevel
  name: string
  state: SnapshotState
  /** The driver's (or the generic store's) record of where it is: volume, image, provider snapshot id, file name. */
  handle: Record<string, string>
  /** Sealed (encrypted) provider secrets for this snapshot. */
  handleSecrets: string | null
  sizeBytes: number | null
  error: string | null
  /** Epoch milliseconds. */
  createdAt: number
  expiresAt: number | null
}

export type SnapshotPatch = Partial<Pick<SnapshotRecord, 'name' | 'state' | 'handle' | 'handleSecrets' | 'sizeBytes' | 'error' | 'expiresAt'>>

/** One thing that was done, and with which key. `on` is a sandbox's id, or a program and its computer. */
export interface ActivityEntry {
  /** Sorts by time. */
  id: string
  owner: string
  at: number
  /** The name of the key. */
  by: string
  via: 'page' | 'mcp' | 'api'
  did: string
  on?: string
  /** Why it was refused or did not work. */
  problem?: string
}

export type SandboxPatch = Partial<Pick<SandboxRecord, 'owner' | 'name' | 'template' | 'templateId' | 'state' | 'handle' | 'handleSecrets' | 'error' | 'progress' | 'startedAt' | 'lastUsedAt' | 'keepRunning'>>
export type TemplatePatch = Partial<Pick<TemplateRecord, 'name' | 'spec' | 'updatedAt'>>

export interface Store {
  sandboxes: {
    insert(r: SandboxRecord): Promise<void>
    get(id: string, owner: string): Promise<SandboxRecord | undefined>
    /** Any owner's sandbox; only for internal bookkeeping (reconciliation, the idle sweep). */
    getAny(id: string): Promise<SandboxRecord | undefined>
    list(owner: string): Promise<SandboxRecord[]>
    update(id: string, owner: string, patch: SandboxPatch): Promise<SandboxRecord | undefined>
    delete(id: string, owner: string): Promise<boolean>
    listAll(): Promise<SandboxRecord[]>
  }
  templates: {
    insert(r: TemplateRecord): Promise<void>
    get(id: string, owner: string): Promise<TemplateRecord | undefined>
    list(owner: string): Promise<TemplateRecord[]>
    update(id: string, owner: string, patch: TemplatePatch): Promise<TemplateRecord | undefined>
    delete(id: string, owner: string): Promise<boolean>
  }
  snapshots: {
    insert(r: SnapshotRecord): Promise<void>
    get(id: string, owner: string): Promise<SnapshotRecord | undefined>
    /** Any owner's snapshot; only for internal bookkeeping (the expiry sweep, deleting a place's leftovers). */
    getAny(id: string): Promise<SnapshotRecord | undefined>
    /** One owner's snapshots, oldest first; `sandboxId` narrows to those taken from one sandbox. */
    list(owner: string, opts?: { sandboxId?: string }): Promise<SnapshotRecord[]>
    update(id: string, owner: string, patch: SnapshotPatch): Promise<SnapshotRecord | undefined>
    delete(id: string, owner: string): Promise<boolean>
    /** Every owner's snapshots (admin). */
    listAll(): Promise<SnapshotRecord[]>
    /** Snapshots whose `expiresAt` is at or before `at`, any owner. */
    listExpired(at: number): Promise<SnapshotRecord[]>
  }
  /** What `sites` sandboxes reached (7 days, 5,000 entries per sandbox). */
  networkLog: {
    /** Adds entries, each stored with its sandbox's owner. */
    append(entries: (NetworkLogEntry & { owner: string; key: string })[]): Promise<void>
    /** One sandbox's entries, newest first; `since` (epoch ms) keeps only newer ones. */
    list(sandboxId: string, owner: string, opts: { limit: number; since?: number }): Promise<NetworkLogEntry[]>
    /** Deletes entries older than `before` and all but the newest `perSandbox` of every sandbox. */
    prune(before: number, perSandbox: number): Promise<void>
    /** Deletes a sandbox's entries. */
    deleteFor(sandboxId: string): Promise<void>
  }
  /** What was done (30 days, 5,000 entries per owner). */
  activity: {
    add(entry: ActivityEntry): Promise<void>
    /** Newest first; `before` is the id of the last one already seen. */
    list(owner: string, opts: { limit: number; before?: string }): Promise<ActivityEntry[]>
    prune(before: number, perOwner: number): Promise<void>
  }
  places: {
    list(): Promise<PlaceRecord[]>
    get(id: string): Promise<PlaceRecord | undefined>
    /** Inserting with isDefault clears any other default in the same call. */
    insert(r: PlaceRecord): Promise<void>
    /** Setting isDefault true clears any other default in the same call. */
    update(id: string, patch: PlacePatch): Promise<PlaceRecord | undefined>
    delete(id: string): Promise<boolean>
  }
  /** Service-wide settings (JSON per key), for runtime changes such as the admin page's limits. */
  settings: {
    get(key: string): Promise<unknown>
    /** `undefined` removes the key. */
    set(key: string, value: unknown): Promise<void>
  }
  close(): Promise<void>
}
