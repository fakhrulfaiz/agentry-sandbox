/**
 * Service configuration, read once from the environment. A missing or invalid
 * value fails startup with a `ConfigError` that names the variable.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

/** Quotas that stop a caller (or an agent) from creating or running too many sandboxes. */
export interface Limits {
  maxPerOwner: number
  maxRunningPerOwner: number
  maxTotal: number
  maxRunningTotal: number
  /** Creates plus resets per owner in any rolling hour. */
  maxCreatesPerHour: number
  /** Largest per-sandbox resources a template may ask for. */
  maxCpus: number
  maxMemoryMb: number
  /** Per-owner overrides of the per-owner limits. */
  owners: Record<string, Partial<Pick<Limits, 'maxPerOwner' | 'maxRunningPerOwner' | 'maxCreatesPerHour'>>>
}

export interface SandboxConfig {
  port: number
  /** Where people open the page, for links given to agents (no slash at the end); null: the address the agent used. */
  publicUrl: string | null
  /** `postgres://...`, or `sqlite:<file>` for one person on one computer. */
  databaseUrl: string
  /** Whose sandboxes a request with an API key but no `X-Agentry-Owner` is about; null: the header is required. */
  /** Whose sandboxes the page shows to somebody signed in with an admin key; null: nobody's, they only manage the service. */
  adminOwner: string | null
  defaultOwner: string | null
  /** For places of others only (E2B, Daytona): no Docker of this computer is looked for or offered. */
  hostedOnly: boolean
  /** Folder of the sandboxes that run on this computer without a container; null: that place is not offered. */
  thisComputerDir: string | null
  /** Accepted API keys as `sha256:<64 hex>`; the plaintext key is never stored. */
  apiKeyHashes: string[]
  /** Admin keys (the parts of the page that manage the service, and /v1/admin), same format; empty turns the admin surface off. */
  adminKeyHashes: string[]
  /** Derives each sandbox's envd access token (HMAC); at least 32 bytes. */
  secret: string
  docker: { socketPath?: string; host?: string }
  envdImage: string
  /** Runs a sandbox that is a whole virtual machine (`isolation: vm`). */
  vmImage: string
  /** The most the system and the files of such a machine may each take, in GB; only what is written takes space. */
  vmDiskGb: number
  /** Image holding DSH's remote helper at /opt/agentry/dsh, injected into every sandbox; empty when `none`. */
  dshRuntimeImage: string
  defaultImage: string
  idleStopMinutes: number
  /** Freeze (docker pause) a running sandbox idle this long, keeping its memory; 0 turns it off. Thawed by any use. */
  pauseMinutes: number
  /** Ready-made sandboxes kept for the default place: `image=count` entries (empty: off). */
  warmPool: { image: string; count: number }[]
  startTimeoutMs: number
  resources: { cpus: number; memoryBytes: number; pids: number }
  /** `loopback`: envd published on 127.0.0.1 only (Docker Desktop); `ip`: the container IP (native Docker). */
  envdReach: 'loopback' | 'ip'
  runtime: 'runc' | 'runsc'
  egress: boolean
  /** Save each template's provisioned base as an image and start later creates from it (Docker places). */
  templateCache: boolean
  /** Most template cache images kept per Docker daemon. */
  templateCacheMax: number
  limits: Limits
  snapshots: SnapshotConfig
  /** A sandbox that is stopped and was not used for this many days is deleted, with its files; 0 never. Snapshots stay. */
  deleteStoppedDays: number
}

/** Snapshot storage and limits. Without `dir` the generic workspace snapshots are off (HTTP 400 `snapshots_off`). */
export interface SnapshotConfig {
  /** Folder on the service host that holds the generic workspace snapshots; null when not set. */
  dir: string | null
  /** The most one generic snapshot may hold (bytes); a bigger one fails. */
  maxBytes: number
  /** The most an uploaded snapshot may be (bytes); a bigger upload is refused with 413. */
  importMaxBytes: number
  /** Days a snapshot is kept before the sweep deletes it; 0 keeps them until deleted. */
  days: number
  /** Snapshots one owner may have (saving or ready); 0 turns saving off. */
  maxPerOwner: number
}

const KEY_HASH = /^sha256:[0-9a-f]{64}$/

type Env = Record<string, string | undefined>

function required(env: Env, name: string): string {
  const value = env[name]?.trim()
  if (!value) throw new ConfigError(`${name} is required`)
  return value
}

function integer(env: Env, name: string, fallback: number, min = 1): number {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min) throw new ConfigError(`${name} must be an integer ≥ ${String(min)}`)
  return n
}

function webUrl(env: Env, name: string): string | null {
  const raw = env[name]?.trim()
  if (!raw) return null
  if (!/^https?:\/\//.test(raw) || !URL.canParse(raw)) throw new ConfigError(`${name} must be a whole http or https address`)
  return raw.replace(/\/+$/, '')
}

function oneOf<T extends string>(env: Env, name: string, allowed: readonly T[], fallback: T): T {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  if (!(allowed as readonly string[]).includes(raw)) throw new ConfigError(`${name} must be one of ${allowed.join(', ')}`)
  return raw as T
}

const OWNER_LIMIT_KEYS = ['maxPerOwner', 'maxRunningPerOwner', 'maxCreatesPerHour'] as const

function ownerLimits(env: Env): Limits['owners'] {
  const raw = env.AGENTRY_SANDBOX_OWNER_LIMITS?.trim()
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ConfigError('AGENTRY_SANDBOX_OWNER_LIMITS must be JSON: {"<owner>": {"maxPerOwner": n, "maxRunningPerOwner": n, "maxCreatesPerHour": n}}')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new ConfigError('AGENTRY_SANDBOX_OWNER_LIMITS must be a JSON object keyed by owner')
  const out: Limits['owners'] = {}
  for (const [owner, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'object' || value === null) throw new ConfigError(`AGENTRY_SANDBOX_OWNER_LIMITS.${owner} must be an object`)
    const entry: Limits['owners'][string] = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!(OWNER_LIMIT_KEYS as readonly string[]).includes(k)) throw new ConfigError(`AGENTRY_SANDBOX_OWNER_LIMITS.${owner}.${k} is not a known limit`)
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new ConfigError(`AGENTRY_SANDBOX_OWNER_LIMITS.${owner}.${k} must be an integer ≥ 0`)
      entry[k as (typeof OWNER_LIMIT_KEYS)[number]] = v
    }
    out[owner] = entry
  }
  return out
}

/** `AGENTRY_SANDBOX_WARM_POOL`: comma-separated `image=count` (the count after the last `=`). */
function warmPool(env: Env): SandboxConfig['warmPool'] {
  const raw = env.AGENTRY_SANDBOX_WARM_POOL?.trim()
  if (!raw) return []
  const out: SandboxConfig['warmPool'] = []
  for (const part of raw.split(',').map((p) => p.trim()).filter(Boolean)) {
    const at = part.lastIndexOf('=')
    const image = at > 0 ? part.slice(0, at).trim() : ''
    const count = Number(part.slice(at + 1))
    if (!image || /\s/.test(image) || !Number.isInteger(count) || count < 1 || count > 20) throw new ConfigError('AGENTRY_SANDBOX_WARM_POOL must be a comma-separated list of <image>=<count> (count 1 to 20)')
    out.push({ image, count })
  }
  return out
}

export function loadConfig(env: Env): SandboxConfig {
  const databaseUrl = required(env, 'AGENTRY_SANDBOX_DATABASE_URL')
  const apiKeyHashes = required(env, 'AGENTRY_SANDBOX_API_KEYS').split(',').map((k) => k.trim()).filter(Boolean)
  if (apiKeyHashes.length === 0 || apiKeyHashes.some((k) => !KEY_HASH.test(k))) {
    throw new ConfigError('AGENTRY_SANDBOX_API_KEYS must be a comma-separated list of sha256:<64 hex>')
  }
  const adminKeyHashes = (env.AGENTRY_SANDBOX_ADMIN_KEYS ?? '').split(',').map((k) => k.trim()).filter(Boolean)
  if (adminKeyHashes.some((k) => !KEY_HASH.test(k))) throw new ConfigError('AGENTRY_SANDBOX_ADMIN_KEYS must be a comma-separated list of sha256:<64 hex>')
  if (adminKeyHashes.some((k) => apiKeyHashes.includes(k))) throw new ConfigError('AGENTRY_SANDBOX_ADMIN_KEYS must differ from AGENTRY_SANDBOX_API_KEYS')
  const secret = required(env, 'AGENTRY_SANDBOX_SECRET')
  if (Buffer.byteLength(secret) < 32) throw new ConfigError('AGENTRY_SANDBOX_SECRET must be at least 32 bytes')
  const hostedOnly = oneOf(env, 'AGENTRY_SANDBOX_HOSTED_ONLY', ['on', 'off'] as const, 'off') === 'on'
  // Nothing answers there, so no Docker of this computer is ever used.
  const host = hostedOnly ? 'tcp://127.0.0.1:1' : env.DOCKER_HOST?.trim()
  return {
    port: integer(env, 'AGENTRY_SANDBOX_PORT', 3090),
    publicUrl: webUrl(env, 'AGENTRY_SANDBOX_PUBLIC_URL'),
    databaseUrl,
    hostedOnly,
    defaultOwner: env.AGENTRY_SANDBOX_DEFAULT_OWNER?.trim() || null,
    adminOwner: env.AGENTRY_SANDBOX_ADMIN_OWNER?.trim() || env.AGENTRY_SANDBOX_DEFAULT_OWNER?.trim() || null,
    thisComputerDir: oneOf(env, 'AGENTRY_SANDBOX_THIS_COMPUTER', ['on', 'off'], 'off') === 'on' ? join(env.AGENTRY_SANDBOX_DATA_DIR?.trim() || join(homedir(), '.agentry-sandbox'), 'this-computer') : null,
    adminKeyHashes,
    apiKeyHashes,
    secret,
    docker: host ? { host } : {},
    envdImage: env.AGENTRY_SANDBOX_ENVD_IMAGE?.trim() || 'ghcr.io/fakhrulfaiz/agentry-envd:envd-v0.6.13',
    vmImage: env.AGENTRY_SANDBOX_VM_IMAGE?.trim() || 'ghcr.io/fakhrulfaiz/agentry-vm:1',
    vmDiskGb: integer(env, 'AGENTRY_SANDBOX_VM_DISK_GB', 20, 2),
    dshRuntimeImage: env.AGENTRY_SANDBOX_DSH_RUNTIME_IMAGE?.trim() === 'none' ? '' : env.AGENTRY_SANDBOX_DSH_RUNTIME_IMAGE?.trim() || 'ghcr.io/fakhrulfaiz/agentry-dsh-runtime:0.3.0-rc.4',
    defaultImage: env.AGENTRY_SANDBOX_DEFAULT_IMAGE?.trim() || 'ghcr.io/fakhrulfaiz/agentry-sandbox:1',
    idleStopMinutes: integer(env, 'AGENTRY_SANDBOX_IDLE_MINUTES', 30),
    pauseMinutes: integer(env, 'AGENTRY_SANDBOX_PAUSE_MINUTES', 5, 0),
    warmPool: warmPool(env),
    startTimeoutMs: integer(env, 'AGENTRY_SANDBOX_START_TIMEOUT_MS', 60_000),
    resources: {
      cpus: integer(env, 'AGENTRY_SANDBOX_CPUS', 2),
      memoryBytes: integer(env, 'AGENTRY_SANDBOX_MEMORY_MB', 4096) * 1024 * 1024,
      pids: integer(env, 'AGENTRY_SANDBOX_PIDS', 4096),
    },
    envdReach: oneOf(env, 'AGENTRY_SANDBOX_ENVD_REACH', ['loopback', 'ip'] as const, 'loopback'),
    runtime: oneOf(env, 'AGENTRY_SANDBOX_RUNTIME', ['runc', 'runsc'] as const, 'runc'),
    egress: oneOf(env, 'AGENTRY_SANDBOX_EGRESS', ['on', 'off'] as const, 'on') === 'on',
    templateCache: oneOf(env, 'AGENTRY_SANDBOX_TEMPLATE_CACHE', ['on', 'off'] as const, 'on') === 'on',
    templateCacheMax: integer(env, 'AGENTRY_SANDBOX_TEMPLATE_CACHE_MAX', 10),
    limits: {
      maxPerOwner: integer(env, 'AGENTRY_SANDBOX_MAX_PER_OWNER', 20, 0),
      maxRunningPerOwner: integer(env, 'AGENTRY_SANDBOX_MAX_RUNNING_PER_OWNER', 2, 0),
      maxTotal: integer(env, 'AGENTRY_SANDBOX_MAX_TOTAL', 50, 0),
      maxRunningTotal: integer(env, 'AGENTRY_SANDBOX_MAX_RUNNING_TOTAL', 10, 0),
      maxCreatesPerHour: integer(env, 'AGENTRY_SANDBOX_MAX_CREATES_PER_HOUR', 20, 0),
      maxCpus: integer(env, 'AGENTRY_SANDBOX_MAX_CPUS', 4),
      maxMemoryMb: integer(env, 'AGENTRY_SANDBOX_MAX_MEMORY_MB', 8192, 128),
      owners: ownerLimits(env),
    },
    snapshots: {
      dir: env.AGENTRY_SANDBOX_SNAPSHOT_DIR?.trim() || null,
      maxBytes: integer(env, 'AGENTRY_SANDBOX_SNAPSHOT_MAX_MB', 2048) * 1024 * 1024,
      importMaxBytes: integer(env, 'AGENTRY_SANDBOX_SNAPSHOT_IMPORT_MAX_MB', 2048, 1) * 1024 * 1024,
      days: integer(env, 'AGENTRY_SANDBOX_SNAPSHOT_DAYS', 30, 0),
      maxPerOwner: integer(env, 'AGENTRY_SANDBOX_MAX_SNAPSHOTS_PER_OWNER', 10, 0),
    },
    deleteStoppedDays: integer(env, 'AGENTRY_SANDBOX_DELETE_STOPPED_DAYS', 0, 0),
  }
}
