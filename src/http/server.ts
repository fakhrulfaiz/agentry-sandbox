/**
 * The Agentry Sandbox HTTP API (`/v1`). Every route but `/v1/health` needs
 * `Authorization: Bearer <key>` (checked against SHA-256 hashes) and
 * `X-Agentry-Owner`; records are owner-scoped, and another owner's id is a
 * 404 like a missing one. Errors are `{ error: { code, message } }`. The wire
 * format is snake_case with times in epoch seconds.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { ArchiveError } from '../snapshots/archive.ts'
import { openSecrets, sealSecrets } from '../crypto/secrets.ts'
import { HostKeyChangedError, type Driver, type RunsIn } from '../places/driver.ts'
import { LOCAL_PLACE_ID, type Place, type PlaceRegistry, type ProbeResult } from '../places/registry.ts'
import type { SandboxConfig } from '../config.ts'
import { ACTIONS, CodeRefused, ComputerNotFound, createComputers, NotDone, ONLY_LOOKS, TooManyComputers } from '../computers.ts'
import { DESKTOP_BROWSERS, GpuUnavailableError, LimitError, NotFoundError, PlaceDisabledError, PlaceUnavailableError, POOL_OWNER, PortPreviewUnsupportedError, QuotaExceededError, SnapshotNotReadyError, SnapshotsOffError, type DesktopBrowser, type SandboxService } from '../sandboxes.ts'
import { normalizeSites } from '../../images/network/policy.ts'
import { networkModeOf } from '../backends/network-mode.ts'
import type { GpuInfo, PlaceRecord, Progress, SandboxRecord, SnapshotLevel, SnapshotRecord, Store, TemplateRecord, TemplateSpec } from '../store/types.ts'
import { createActivity, DID, described, describedTool } from '../activity.ts'
import { handleMcp } from '../mcp/handler.ts'
import { isBrain } from '../places/brains.ts'
import { createOwnerKeys, keyToWire, LOOKS, mayWindow, refused as refusedBy, type KeyLimits } from './owner-keys.ts'
import { createPage } from './page.ts'
import { createPictures } from './picture.ts'
import { relay } from './relay.ts'
import { createGuests, type CameWith } from './guests.ts'
import { createSessions, INERT, mayUse, overHttps, sameOrigin, type Role } from './session.ts'
import { proxyPort, rejectUpgrade, upgradePort } from './port-proxy.ts'

class PlaceInUseError extends Error {
  constructor(placeName: string, count: number) {
    super(`Place '${placeName}' still has ${String(count)} sandbox${count === 1 ? '' : 'es'}; delete them first`)
  }
}

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}
const invalid = (message: string) => new HttpError(400, 'invalid_request', message)

// ---- wire format ---------------------------------------------------------

const sec = (ms: number | null) => (ms === null ? null : Math.floor(ms / 1000))

function templateToWire(t: TemplateSpec): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (t.image !== undefined) out.image = t.image
  if (t.packages !== undefined) out.packages = t.packages
  if (t.setupCommands !== undefined) out.setup_commands = t.setupCommands
  if (t.env !== undefined) out.env = t.env
  // open and off go out as the boolean they always were; only `sites` is a word.
  if (t.network !== undefined) out.network = networkModeOf(t) === 'sites' ? 'sites' : networkModeOf(t) === 'open'
  if (t.allowedSites !== undefined) out.allowed_sites = t.allowedSites
  if (t.isolation !== undefined) out.isolation = t.isolation
  if (t.files !== undefined) out.files = t.files
  if (t.place !== undefined) out.place = t.place
  if (t.gpus !== undefined) out.gpus = t.gpus
  if (t.resources !== undefined) out.resources = { ...(t.resources.cpus !== undefined ? { cpus: t.resources.cpus } : {}), ...(t.resources.memoryMb !== undefined ? { memory_mb: t.resources.memoryMb } : {}) }
  return out
}

/** What a new key may, as the page sends it; null and nothing are everything. */
/** Access keys a service key can make for one user. */
const MOST_KEYS = 20

function limitsFromWire(v: unknown): KeyLimits | undefined {
  if (v === undefined || v === null) return undefined
  const { sandboxes, computers, apps } = v as Record<string, unknown>
  if (typeof v !== 'object' || typeof sandboxes !== 'boolean') throw invalid('may.sandboxes must be true or false')
  if (!LOOKS.some((x) => x === computers)) throw invalid(`may.computers must be one of ${LOOKS.join(', ')}`)
  if (apps !== undefined && (!isStringArray(apps) || apps.length === 0 || apps.length > 50 || apps.some((a) => !/^[^\\/:*?"<>|\u0000-\u001f]{1,100}$/.test(a)))) throw invalid('may.apps must be a list of programs, such as EXCEL.EXE')
  return { sandboxes, computers: computers as KeyLimits['computers'], ...(apps ? { apps } : {}) }
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

function placeIdFromWire(v: unknown, field: string): string {
  if (typeof v !== 'string' || !v.trim() || v.length > 100) throw invalid(`${field} must be a place id`)
  return v
}
function gpusFromWire(v: unknown, field: string): number | 'all' {
  if (v === 'all' || (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 64)) return v
  throw invalid(`${field} must be a whole number of GPUs or "all"`)
}

/** Validates a wire template; throws 400 on anything malformed. */
export function templateFromWire(v: unknown): TemplateSpec {
  if (v === undefined || v === null) return {}
  if (typeof v !== 'object' || Array.isArray(v)) throw invalid('template must be an object')
  const w = v as Record<string, unknown>
  const t: TemplateSpec = {}
  if (w.image !== undefined) {
    if (typeof w.image !== 'string' || !w.image.trim() || /\s/.test(w.image)) throw invalid('template.image must be an image reference')
    t.image = w.image
  }
  if (w.packages !== undefined) {
    if (!isStringArray(w.packages) || w.packages.some((p) => !/^[A-Za-z0-9][A-Za-z0-9.+:_=~-]*$/.test(p))) throw invalid('template.packages must be a list of package names')
    t.packages = w.packages
  }
  if (w.setup_commands !== undefined) {
    if (!isStringArray(w.setup_commands)) throw invalid('template.setup_commands must be a list of strings')
    t.setupCommands = w.setup_commands
  }
  if (w.env !== undefined) {
    if (typeof w.env !== 'object' || w.env === null || Array.isArray(w.env)) throw invalid('template.env must be an object')
    const env = w.env as Record<string, unknown>
    for (const [k, val] of Object.entries(env)) if (!ENV_KEY.test(k) || typeof val !== 'string') throw invalid(`template.env.${k} is not a valid variable`)
    t.env = env as Record<string, string>
  }
  if (w.network !== undefined) {
    // The older boolean still works: true is open, false is off.
    if (typeof w.network === 'boolean') t.network = w.network ? 'open' : 'off'
    else if (w.network === 'open' || w.network === 'sites' || w.network === 'off') t.network = w.network
    else throw invalid("template.network must be 'open', 'sites' or 'off' (true and false also work)")
  }
  if (w.allowed_sites !== undefined) {
    if (!isStringArray(w.allowed_sites)) throw invalid('template.allowed_sites must be a list of strings')
    try {
      t.allowedSites = normalizeSites(w.allowed_sites)
    } catch (e) {
      throw invalid(`template.${e instanceof Error ? e.message : 'allowed_sites is not valid'}`)
    }
  }
  if (w.isolation !== undefined) {
    if (w.isolation !== 'standard' && w.isolation !== 'strong' && w.isolation !== 'vm') throw invalid("template.isolation must be 'standard', 'strong' or 'vm'")
    t.isolation = w.isolation
  }
  if (w.files !== undefined) {
    if (!Array.isArray(w.files) || !w.files.every((f) => f && typeof f === 'object' && typeof (f as { path?: unknown }).path === 'string' && typeof (f as { content?: unknown }).content === 'string')) {
      throw invalid('template.files must be a list of { path, content }')
    }
    const files = w.files as { path: string; content: string }[]
    if (files.some((f) => !f.path || f.path.includes('\0'))) throw invalid('template.files paths must be non-empty')
    t.files = files.map((f) => ({ path: f.path, content: f.content }))
  }
  if (w.place !== undefined) t.place = placeIdFromWire(w.place, 'template.place')
  if (w.gpus !== undefined) t.gpus = gpusFromWire(w.gpus, 'template.gpus')
  if (w.resources !== undefined) {
    const r = w.resources as Record<string, unknown> | null
    if (!r || typeof r !== 'object') throw invalid('template.resources must be an object')
    const res: NonNullable<TemplateSpec['resources']> = {}
    if (r.cpus !== undefined) {
      if (typeof r.cpus !== 'number' || r.cpus < 0.1 || r.cpus > 64) throw invalid('template.resources.cpus must be between 0.1 and 64')
      res.cpus = r.cpus
    }
    if (r.memory_mb !== undefined) {
      if (typeof r.memory_mb !== 'number' || !Number.isInteger(r.memory_mb) || r.memory_mb < 128 || r.memory_mb > 262_144) throw invalid('template.resources.memory_mb must be an integer between 128 and 262144')
      res.memoryMb = r.memory_mb
    }
    t.resources = res
  }
  if (t.isolation === 'vm' && t.gpus !== undefined && t.gpus !== 0) throw invalid('template.isolation: a full virtual machine cannot use GPUs')
  if (t.isolation === 'strong' && t.gpus !== undefined && t.gpus !== 0) throw invalid('template.isolation: GPU templates cannot use strong isolation (gVisor does not fully support GPUs)')
  return t
}

/** System and Agentry directories a workspace volume must not shadow. */
const RESERVED_PATHS = ['/opt/agentry', '/proc', '/sys', '/dev', '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/boot', '/run', '/var/run', '/var/lib']
const WORKSPACE_PATH = /^(\/[A-Za-z0-9._-]+)+$/
function workspacePathFromWire(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string' || !WORKSPACE_PATH.test(v) || v.split('/').some((seg) => seg === '.' || seg === '..') || v.length > 200) {
    throw invalid('workspace_path must be a clean absolute path such as /workspace')
  }
  if (RESERVED_PATHS.some((r) => v === r || v.startsWith(`${r}/`))) throw invalid(`workspace_path must not be inside ${v.split('/').slice(0, 3).join('/')}, which the sandbox image needs`)
  return v
}

const PROFILE_KEY = /^[A-Za-z0-9_-]{1,64}$/
function profileKeyFromWire(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string' || !PROFILE_KEY.test(v)) throw invalid('profile_key must be 1 to 64 letters, digits, - or _')
  return v
}

const progressToWire = (p: Progress) => ({
  stage: p.stage,
  ...(p.step !== undefined ? { step: p.step } : {}),
  ...(p.steps !== undefined ? { steps: p.steps } : {}),
  ...(p.detail !== undefined ? { detail: p.detail } : {}),
  updated_at: sec(p.updatedAt),
})

/** What the sandbox really runs in: what its template asks for, else what its place does by itself. */
function runsIn(t: TemplateSpec, place: Place | undefined): RunsIn | null {
  if (t.isolation === 'vm') return 'vm'
  if (t.isolation === 'strong') return 'gvisor'
  const usual = place?.driver.capabilities.runsIn ?? null
  return t.isolation === 'standard' && usual === 'gvisor' ? 'container' : usual
}

const sandboxToWire = (r: SandboxRecord, defaultImage: string, place: Place | undefined) => ({
  id: r.id,
  object: 'sandbox',
  name: r.name,
  backend: r.backend,
  place: r.backend,
  gpus: r.template.gpus ?? 0,
  state: r.state,
  template_id: r.templateId,
  image: r.template.image ?? defaultImage,
  workspace_path: r.template.workspacePath ?? '/workspace',
  runs_in: runsIn(r.template, place),
  ...(r.template.profileKey ? { profile_key: r.template.profileKey } : {}),
  template: templateToWire(r.template),
  error: r.error,
  ...(r.state === 'provisioning' && r.progress ? { progress: progressToWire(r.progress) } : {}),
  created_at: sec(r.createdAt),
  started_at: sec(r.startedAt),
  last_used_at: sec(r.lastUsedAt),
  keep_running: r.keepRunning ?? false,
  // Frozen in place while nobody uses it; any use wakes it.
  ...(r.state === 'running' && r.handle.paused === 'true' ? { asleep: true } : {}),
  ...unreachableToWire(r, place),
})

/** Kinds whose machine is only trusted by the key or certificate that an admin confirmed. */
const PINNED = new Set(['docker-ssh', 'ssh-machine', 'proxmox'])

/** Set while the computer of a sandbox does not answer: `state` is then only what was last known. */
function unreachableToWire(r: SandboxRecord, place: Place | undefined): { unreachable?: { place: string; reason: string; last_seen_at: number | null } } {
  if (!place) return { unreachable: { place: r.backend, reason: 'the place is no longer configured', last_seen_at: null } }
  const known = place.known()
  return !known || known.ok ? {} : { unreachable: { place: place.name, reason: known.reason, last_seen_at: sec(known.seenAt ?? null) } }
}

/** A snapshot as the API shows it. Where it is kept and its provider handle stay inside the service. */
const snapshotToWire = (s: SnapshotRecord) => ({
  id: s.id,
  object: 'snapshot',
  sandbox_id: s.sandboxId || null,
  place: s.place,
  level: s.level,
  name: s.name,
  state: s.state,
  size_bytes: s.sizeBytes,
  error: s.error,
  created_at: sec(s.createdAt),
  expires_at: sec(s.expiresAt),
})

const LEVELS: SnapshotLevel[] = ['workspace', 'disk', 'memory']
function snapshotInputFromWire(b: Record<string, unknown>): { name?: string; level?: SnapshotLevel; stopFirst?: boolean } {
  if (b.name !== undefined && (typeof b.name !== 'string' || b.name.length > 200)) throw invalid('name must be a string of at most 200 characters')
  if (b.level !== undefined && !LEVELS.includes(b.level as SnapshotLevel)) throw invalid(`level must be one of ${LEVELS.join(', ')}`)
  if (b.stop_first !== undefined && typeof b.stop_first !== 'boolean') throw invalid('stop_first must be true or false')
  return { ...(typeof b.name === 'string' ? { name: b.name } : {}), ...(b.level !== undefined ? { level: b.level as SnapshotLevel } : {}), ...(b.stop_first !== undefined ? { stopFirst: b.stop_first } : {}) }
}
const snapshotIdFromWire = (v: unknown, field: string): string => {
  if (typeof v !== 'string' || !/^snap_[0-9a-f]{32}$/.test(v)) throw invalid(`${field} must be a snapshot id`)
  return v
}

const templateRecordToWire = (t: TemplateRecord) => ({ id: t.id, object: 'template', name: t.name, spec: templateToWire(t.spec), created_at: sec(t.createdAt), updated_at: sec(t.updatedAt) })

const gpusWire = (gpus: GpuInfo[] | undefined) => ({ count: gpus?.length ?? 0, models: [...new Set((gpus ?? []).map((g) => g.name))] })
const HOST_KEY = /^SHA256:[A-Za-z0-9+/]{20,}={0,2}$/

const list = <T>(data: T[]) => ({ object: 'list', data })

// ---- routing -------------------------------------------------------------

interface Ctx {
  owner: string
  /** The key that names its owner in each request, such as the one of an Agentry server. */
  service: boolean
  may?: KeyLimits
  body: () => Promise<Record<string, unknown>>
  req: http.IncomingMessage
  res: http.ServerResponse
}
type Result = { status: number; body?: unknown } | 'handled'
interface Route {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** Path as OpenAPI writes it, e.g. `/v1/sandboxes/{id}`. */
  openapi: string
}

/** Every route; the OpenAPI drift test compares this list with `openapi/agentry-sandbox.yaml`. */
export const ROUTES: Route[] = [
  { method: 'GET', openapi: '/v1/health' },
  { method: 'GET', openapi: '/v1/backends' },
  { method: 'GET', openapi: '/v1/limits' },
  { method: 'GET', openapi: '/v1/me' },
  { method: 'GET', openapi: '/v1/keys' },
  { method: 'POST', openapi: '/v1/keys' },
  { method: 'DELETE', openapi: '/v1/keys/{id}' },
  { method: 'GET', openapi: '/v1/activity' },
  { method: 'GET', openapi: '/v1/computers' },
  { method: 'POST', openapi: '/v1/computers/codes' },
  { method: 'POST', openapi: '/v1/computers/link' },
  { method: 'GET', openapi: '/v1/computers/socket' },
  { method: 'DELETE', openapi: '/v1/computers/{id}' },
  { method: 'POST', openapi: '/v1/computers/{id}/stop' },
  { method: 'GET', openapi: '/v1/computers/{id}/apps' },
  { method: 'POST', openapi: '/v1/computers/{id}/apps' },
  { method: 'GET', openapi: '/v1/computers/{id}/windows/{window}/live' },
  { method: 'GET', openapi: '/v1/computers/{id}/windows/{window}/control' },
  { method: 'POST', openapi: '/v1/computers/{id}/windows/{window}/act' },
  { method: 'POST', openapi: '/v1/sandboxes' },
  { method: 'GET', openapi: '/v1/sandboxes' },
  { method: 'GET', openapi: '/v1/sandboxes/{id}' },
  { method: 'DELETE', openapi: '/v1/sandboxes/{id}' },
  { method: 'GET', openapi: '/v1/sandboxes/{id}/network-log' },
  { method: 'POST', openapi: '/v1/sandboxes/{id}/brain' },
  { method: 'PUT', openapi: '/v1/sandboxes/{id}/network' },
  { method: 'POST', openapi: '/v1/sandboxes/{id}/start' },
  { method: 'POST', openapi: '/v1/sandboxes/{id}/stop' },
  { method: 'POST', openapi: '/v1/sandboxes/{id}/check' },
  { method: 'PUT', openapi: '/v1/sandboxes/{id}/keep-running' },
  { method: 'GET', openapi: '/v1/sandboxes/{id}/screen' },
  { method: 'POST', openapi: '/v1/sandboxes/{id}/reset' },
  { method: 'POST', openapi: '/v1/sandboxes/{id}/snapshots' },
  { method: 'POST', openapi: '/v1/sandboxes/{id}/restore' },
  { method: 'PUT', openapi: '/v1/sandboxes/{id}/desktop-browser' },
  { method: 'GET', openapi: '/v1/snapshots' },
  { method: 'POST', openapi: '/v1/snapshots/import' },
  { method: 'GET', openapi: '/v1/snapshots/{id}' },
  { method: 'GET', openapi: '/v1/snapshots/{id}/download' },
  { method: 'DELETE', openapi: '/v1/snapshots/{id}' },
  { method: 'GET', openapi: '/v1/sandboxes/{id}/envd/{path}' },
  { method: 'POST', openapi: '/v1/sandboxes/{id}/envd/{path}' },
  { method: 'GET', openapi: '/v1/sandboxes/{id}/ports/{port}/{path}' },
  { method: 'POST', openapi: '/v1/sandboxes/{id}/ports/{port}/{path}' },
  { method: 'POST', openapi: '/v1/templates' },
  { method: 'GET', openapi: '/v1/templates' },
  { method: 'GET', openapi: '/v1/templates/{id}' },
  { method: 'PUT', openapi: '/v1/templates/{id}' },
  { method: 'DELETE', openapi: '/v1/templates/{id}' },
  { method: 'GET', openapi: '/v1/admin/places' },
  { method: 'POST', openapi: '/v1/admin/places' },
  { method: 'POST', openapi: '/v1/admin/places/test' },
  { method: 'PUT', openapi: '/v1/admin/places/{id}' },
  { method: 'DELETE', openapi: '/v1/admin/places/{id}' },
  { method: 'GET', openapi: '/v1/admin/keys' },
  { method: 'POST', openapi: '/v1/admin/keys' },
  { method: 'PUT', openapi: '/v1/admin/keys/{id}' },
  { method: 'DELETE', openapi: '/v1/admin/keys/{id}' },
  { method: 'GET', openapi: '/v1/admin/snapshots' },
  { method: 'DELETE', openapi: '/v1/admin/snapshots/{id}' },
]

/** A place's capabilities as it can use them now: `strong` only when gVisor (`runsc`) is installed on its host, `vm` only when KVM is there. */
function capabilitiesOf(driver: Driver, probed: ProbeResult): Record<string, unknown> {
  const { networkModes, runsIn: usual, ...c } = driver.capabilities
  return { ...c, runs_in: usual, network_modes: networkModes, isolation: c.isolation.filter((i) => !(i === 'strong' && probed.ok && probed.runsc === false) && !(i === 'vm' && !(probed.ok && probed.vm === true))) }
}

const MAX_BODY = 1024 * 1024

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY) throw new HttpError(413, 'invalid_request', 'body is larger than 1 MiB')
    parts.push(chunk)
  }
  if (size === 0) return {}
  try {
    const v = JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('not an object')
    return v as Record<string, unknown>
  } catch {
    throw invalid('body must be a JSON object')
  }
}

export function createServer(deps: { config: SandboxConfig; service: SandboxService; store: Store; places: PlaceRegistry }): http.Server {
  const { config, service, store, places } = deps
  /** The default place's driver, as the "backend" the admin overview describes. */
  const backendOf = async () => {
    const place = places.default()
    const { driver } = place
    const { gpus: _g, ...av } = await place.probe()
    return { kind: driver.kind, capabilities: driver.capabilities, available: av, describeImage: driver.describeImage?.bind(driver) }
  }
  const keyHashes = config.apiKeyHashes.map((k) => Buffer.from(k.slice('sha256:'.length), 'hex'))
  const adminHashes = config.adminKeyHashes.map((k) => Buffer.from(k.slice('sha256:'.length), 'hex'))
  const ownerKeys = createOwnerKeys(store)
  const sessions = createSessions(config.secret)
  const guests = createGuests()
  const computers = createComputers(store)
  const activity = createActivity(store)
  /** Marks what a tool of `/mcp` asks of this service itself: the tool is in the activity already. */
  const inner = randomBytes(16).toString('hex')
  const page = createPage()
  /** A sandbox as the API shows it. Its place is asked in the background when that was long ago, so no list waits for a computer that is off. */
  const wire = (r: SandboxRecord) => {
    const place = places.get(r.backend)
    void place?.probe()
    return sandboxToWire(r, config.defaultImage, place)
  }
  const pictures = createPictures(service)
  const bearerOf = (req: http.IncomingMessage): string | undefined => /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]

  /** The admin surface takes only admin keys; an API key is refused there (and an admin key is refused on /v1). */
  function adminAuthorized(req: http.IncomingMessage): boolean {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')
    if (!m) return false
    const digest = createHash('sha256').update(m[1]!).digest()
    return adminHashes.some((h) => h.length === digest.length && timingSafeEqual(h, digest))
  }

  const probeOf = async (driver: Driver) => {
    try {
      return await driver.probe()
    } catch (e) {
      return { ok: false as const, reason: e instanceof Error ? e.message : String(e), gpus: undefined }
    }
  }

  /** Builds a driver from request fields; a bad kind or config answers 400. */
  function buildDriver(kind: string, cfg: Record<string, unknown>, secrets: Record<string, string>, forTest = false): Driver {
    const record: PlaceRecord = { id: 'candidate', name: 'candidate', kind, config: cfg, secrets: null, enabled: true, isDefault: false, maxRunning: null, gpus: null, createdAt: 0, updatedAt: 0 }
    try {
      return places.makeDriver(record, secrets, forTest ? { forTest: true } : undefined)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw invalid(/unknown place kind/.test(msg) ? 'unknown place kind' : msg)
    }
  }
  const objectField = (v: unknown, field: string): Record<string, unknown> => {
    if (v === undefined) return {}
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw invalid(`${field} must be an object`)
    return v as Record<string, unknown>
  }
  const secretsField = (v: unknown): Record<string, string> => {
    const o = objectField(v, 'secrets')
    if (Object.values(o).some((x) => typeof x !== 'string')) throw invalid('secrets must map names to strings')
    return o as Record<string, string>
  }
  const hostKeyField = (v: unknown): string => {
    if (typeof v !== 'string' || !HOST_KEY.test(v)) throw invalid('host_key must look like SHA256:<base64>')
    return v
  }
  const maxRunningField = (v: unknown): number | null => {
    if (v === null) return null
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw invalid('max_running must be a whole number or null')
    return v
  }

  async function adminPlaces() {
    const records = new Map((await store.places.list()).map((r) => [r.id, r]))
    const all = await service.listEverything()
    const live = places.list()
    const view = async (p: { id: string; name: string; kind: string; enabled: boolean; isDefault: boolean; maxRunning: number | null; probe?: () => Promise<ProbeResult>; gpus: GpuInfo[] }) => {
      const rec = records.get(p.id)
      const probed = p.probe ? await p.probe() : { ok: false as const, reason: 'This place could not be set up (unknown kind or unreadable credentials).', gpus: undefined }
      return {
        id: p.id, name: p.name, kind: p.kind, enabled: p.enabled, default: p.isDefault, max_running: p.maxRunning,
        config: p.id === LOCAL_PLACE_ID ? {} : rec?.config ?? {}, has_secrets: rec?.secrets != null,
        available: probed.ok, ...(probed.ok ? (probed.asleep ? { asleep: true } : {}) : { reason: probed.reason }),
        gpus: gpusWire(probed.ok && probed.gpus && probed.gpus.length > 0 ? probed.gpus : p.gpus), sandboxes: all.filter((r) => r.backend === p.id).length,
      }
    }
    const out = await Promise.all(live.map((p) => view(p)))
    const missing = [...records.values()].filter((r) => !live.some((p) => p.id === r.id))
    for (const r of missing) out.push(await view({ id: r.id, name: r.name, kind: r.kind, enabled: r.enabled, isDefault: false, maxRunning: r.maxRunning, gpus: r.gpus ?? [] }))
    return out
  }

  async function dispatchPlaces(method: string, id: string | undefined, body: () => Promise<Record<string, unknown>>): Promise<{ status: number; body?: unknown }> {
    if (!id && method === 'GET') return { status: 200, body: { data: await adminPlaces() } }
    const viewOne = async (pid: string) => (await adminPlaces()).find((p) => p.id === pid)
    if (id === 'test' && method === 'POST') {
      const b = await body()
      if (typeof b.kind !== 'string') throw invalid('kind is required')
      const cfg = { ...objectField(b.config, 'config') }
      delete cfg.host_key // connect without trusting a key; the fingerprint seen is returned
      const driver = buildDriver(b.kind, cfg, secretsField(b.secrets), true)
      try {
        // Reachability only: nothing runs on a machine whose key is not yet confirmed (no GPU discovery, no pulls).
        const probed = await probeOf(driver)
        const hostKey = driver.observedHostKey?.()
        return { status: 200, body: { ok: probed.ok, ...(probed.ok ? {} : { reason: probed.reason }), ...(hostKey ? { host_key: hostKey } : {}), ...(probed.ok && probed.gpus && probed.gpus.length > 0 ? { gpus: gpusWire(probed.gpus) } : {}) } }
      } finally {
        await driver.close?.().catch(() => {})
      }
    }
    if (!id && method === 'POST') {
      const b = await body()
      const pname = name(b)
      if (typeof b.kind !== 'string' || !b.kind) throw invalid('kind is required')
      if (b.kind === 'docker') throw invalid('the local Docker place is built in')
      const cfg = { ...objectField(b.config, 'config') }
      if (b.host_key !== undefined) cfg.host_key = hostKeyField(b.host_key)
      if (PINNED.has(b.kind) && !cfg.host_key) throw invalid('host_key is required: test the connection and confirm the host key first')
      const secrets = secretsField(b.secrets)
      const driver = buildDriver(b.kind, cfg, secrets)
      let gpus: GpuInfo[] | null = null
      try {
        // GPUs are looked for once, now that the host key is pinned, and stored.
        const found = (await driver.discoverGpus?.().catch(() => undefined)) ?? []
        if (found.length > 0) gpus = found
      } finally {
        await driver.close?.().catch(() => {})
      }
      const t = Date.now()
      const rec: PlaceRecord = {
        id: `place_${randomBytes(8).toString('hex')}`, name: pname, kind: b.kind, config: cfg,
        secrets: Object.keys(secrets).length > 0 ? sealSecrets(config.secret, secrets) : null,
        enabled: b.enabled === undefined ? true : b.enabled === true, isDefault: false,
        maxRunning: b.max_running === undefined ? null : maxRunningField(b.max_running), gpus, createdAt: t, updatedAt: t,
      }
      await store.places.insert(rec)
      await places.reload()
      return { status: 201, body: await viewOne(rec.id) }
    }
    if (id && id !== 'test' && method === 'PUT') {
      const b = await body()
      let rec = await store.places.get(id)
      if (!rec && id === LOCAL_PLACE_ID) {
        const t = Date.now()
        rec = { id, name: places.get(id)?.name ?? 'Local Docker', kind: 'docker', config: {}, secrets: null, enabled: true, isDefault: false, maxRunning: null, gpus: null, createdAt: t, updatedAt: t }
        await store.places.insert(rec)
      }
      if (!rec) throw new NotFoundError(`place ${id} not found`)
      const isLocal = id === LOCAL_PLACE_ID
      const patch: Record<string, unknown> = { updatedAt: Date.now() }
      if (b.name !== undefined) patch.name = name(b)
      if (b.max_running !== undefined) patch.maxRunning = maxRunningField(b.max_running)
      if (b.enabled !== undefined) {
        if (typeof b.enabled !== 'boolean') throw invalid('enabled must be true or false')
        if (!b.enabled && places.get(id)?.isDefault) throw invalid('make another place the default before disabling this one')
        patch.enabled = b.enabled
      }
      if (b.default !== undefined) {
        if (b.default !== true) throw invalid('default can only be set to true (make another place the default instead)')
        if (!(b.enabled ?? rec.enabled)) throw new PlaceDisabledError(rec.name)
        patch.isDefault = true
      }
      const connectionChanged = b.config !== undefined || b.secrets !== undefined || b.host_key !== undefined
      let cfg: Record<string, unknown> = { ...rec.config }
      let effective: Record<string, string> = rec.secrets ? openSecrets(config.secret, rec.secrets) : {}
      if (connectionChanged) {
        if (isLocal) throw invalid('the local Docker place has no connection settings')
        cfg = b.config !== undefined ? { ...objectField(b.config, 'config') } : { ...rec.config }
        if (b.host_key !== undefined) cfg.host_key = hostKeyField(b.host_key)
        // A save that leaves the key out keeps the pinned one; a remote place never ends up unpinned.
        if (cfg.host_key === undefined && rec.config.host_key !== undefined) cfg.host_key = rec.config.host_key
        if (PINNED.has(rec.kind) && !cfg.host_key) throw invalid('host_key is required: test the connection and confirm the host key first')
        const secrets = b.secrets !== undefined ? secretsField(b.secrets) : undefined
        // The key of a hosted service is a bearer secret: a new address must come with the key typed again, or the stored key would be sent there.
        if ((rec.kind === 'e2b' || rec.kind === 'daytona') && !secrets?.api_key && (['api_url', 'sandbox_host'] as const).some((k) => String(cfg[k] ?? '') !== String(rec.config[k] ?? ''))) throw invalid('re-enter the API key when changing the address')
        if (rec.kind === 'proxmox' && !secrets?.token && String(cfg.url ?? '') !== String(rec.config.url ?? '')) throw invalid('re-enter the API token when changing the address')
        if (secrets) effective = secrets
        patch.config = cfg
        if (secrets) patch.secrets = Object.keys(secrets).length > 0 ? sealSecrets(config.secret, secrets) : null
      }
      // Refresh GPUs on every Save, even when the connection is untouched: the stored key and pinned host key are
      // enough, so a plain name/enable change still discovers a GPU added after the place was first saved.
      if (!isLocal) {
        try {
          const candidate = buildDriver(rec.kind, cfg, effective)
          try {
            const found = (await candidate.discoverGpus?.().catch(() => undefined)) ?? []
            if (found.length > 0) patch.gpus = found
          } finally {
            await candidate.close?.().catch(() => {})
          }
        } catch (e) {
          // A failed refresh must never block a Save; keep the last known GPUs. Bad new connection details already
          // failed validation above.
          if (connectionChanged) throw e
        }
      }
      await store.places.update(id, patch)
      await places.reload()
      return { status: 200, body: await viewOne(id) }
    }
    if (id && id !== 'test' && method === 'DELETE') {
      if (id === LOCAL_PLACE_ID) throw invalid('the local Docker place cannot be deleted')
      const rec = await store.places.get(id)
      if (!rec) throw new NotFoundError(`place ${id} not found`)
      const n = (await service.listEverything()).filter((r) => r.backend === id).length
      if (n > 0) throw new PlaceInUseError(rec.name, n)
      await store.places.delete(id)
      await places.reload()
      return { status: 200, body: { id, object: 'place.deleted', deleted: true } }
    }
    throw new HttpError(404, 'not_found', 'route not found')
  }

  /** `/v1/admin/...`: every owner's sandboxes, the service overview and the live limits. */
  async function dispatchAdmin(method: string, path: string, body: () => Promise<Record<string, unknown>>, query: URLSearchParams): Promise<{ status: number; body?: unknown }> {
    const [, , , a, id, action] = path.split('/')
    if (a === 'overview' && !id && method === 'GET') {
      const backend = await backendOf()
      const av = backend.available
      const info = av.ok && backend.describeImage ? await backend.describeImage(config.defaultImage) : undefined
      const all = await service.listEverything()
      const count = (state: string) => all.filter((r) => r.state === state).length
      return { status: 200, body: {
        backend: { kind: backend.kind, available: av.ok, ...(av.ok ? { version: av.version } : { reason: av.reason }), default_image: { name: config.defaultImage, ...(info ?? {}) } },
        config: {
          envd_reach: config.envdReach, runtime: config.runtime, egress: config.egress, idle_stop_minutes: config.idleStopMinutes,
          default_resources: { cpus: config.resources.cpus, memory_mb: Math.round(config.resources.memoryBytes / 1024 / 1024), pids: config.resources.pids },
        },
        counts: { total: all.length, running: count('running'), stopped: count('stopped'), provisioning: count('provisioning'), failed: count('failed'), owners: new Set(all.map((r) => r.owner)).size },
      } }
    }
    if (a === 'sandboxes') {
      if (!id && method === 'GET') return { status: 200, body: list((await service.listEverything()).map((r) => ({ ...wire(r), owner: r.owner }))) }
      const owner = id ? await service.ownerOf(id) : undefined
      if (!id || owner === undefined) throw new NotFoundError(`sandbox ${id ?? ''} not found`)
      if (!action && method === 'DELETE') {
        await service.destroy(owner, id, { force: query.get('force') === 'true' })
        return { status: 200, body: { id, object: 'sandbox.deleted', deleted: true } }
      }
      if (action === 'start' && method === 'POST') return { status: 200, body: { ...wire(await service.start(owner, id)), owner } }
      if (action === 'stop' && method === 'POST') return { status: 200, body: { ...wire(await service.stop(owner, id)), owner } }
      if (action === 'network-log' && method === 'GET') {
        const number = (key: string): number | undefined => {
          const v = query.get(key)
          if (v === null || v === '') return undefined
          if (!/^\d+$/.test(v)) throw invalid(`${key} must be a whole number`)
          return Number(v)
        }
        const group = query.get('group')
        if (group !== null && group !== 'host') throw invalid("group must be 'host'")
        const limit = Math.min(Math.max(number('limit') ?? 200, 1), 5000)
        const sinceRaw = query.get('since')
        const since = sinceRaw === null || sinceRaw === '' ? undefined : /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : Date.parse(sinceRaw) / 1000
        if (since !== undefined && Number.isNaN(since)) throw invalid('since must be epoch seconds or an ISO time')
        const log = await service.networkLog(owner, id, { limit, ...(since !== undefined ? { since: since * 1000 } : {}), ...(group ? { group: 'host' as const } : {}) })
        return { status: 200, body: { object: 'list', logged: log.logged, data: log.data } }
      }
    }
    if (a === 'snapshots') {
      if (!id && method === 'GET') return { status: 200, body: list((await service.listEverySnapshot()).map((x) => ({ ...snapshotToWire(x), owner: x.owner }))) }
      const owner = id ? await service.snapshotOwnerOf(id) : undefined
      if (!id || owner === undefined) throw new NotFoundError('snapshot')
      if (method === 'DELETE') {
        await service.deleteSnapshot(owner, id)
        return { status: 200, body: { id, object: 'snapshot.deleted', deleted: true } }
      }
    }
    if (a === 'keys') {
      if (!id && method === 'GET') return { status: 200, body: list((await ownerKeys.list()).map(keyToWire)) }
      if (!id && method === 'POST') {
        const b = await body()
        const keyName = name(b)
        if (typeof b.owner !== 'string' || !b.owner.trim() || b.owner.length > 200) throw invalid('owner is required (1-200 characters)')
        const { record, key } = await ownerKeys.create(keyName, b.owner.trim(), limitsFromWire(b.may))
        // The only time the key is shown.
        return { status: 201, body: { ...keyToWire(record), key } }
      }
      if (id && method === 'PUT') {
        const { may } = await body()
        if (may === undefined) throw invalid('may is required; null is everything')
        const record = await ownerKeys.limit(id, limitsFromWire(may))
        if (!record) throw new NotFoundError('key')
        // What is open now was opened with what it could do before.
        guests.endKey(id)
        return { status: 200, body: keyToWire(record) }
      }
      if (id && method === 'DELETE') {
        if (!(await ownerKeys.revoke(id))) throw new NotFoundError('key')
        guests.endKey(id)
        return { status: 200, body: { id, object: 'owner_key.deleted', deleted: true } }
      }
    }
    if (a === 'places') return dispatchPlaces(method, id, body)
    if (a === 'limits' && !id) {
      const view = () => ({ limits: service.limits(), defaults: config.limits, overrides: service.limitOverrides() })
      if (method === 'GET') return { status: 200, body: view() }
      if (method === 'PUT') {
        const b = await body()
        await service.setLimits((b.overrides ?? {}) as Record<string, never>)
        return { status: 200, body: view() }
      }
      if (method === 'DELETE') {
        await service.setLimits(null)
        return { status: 200, body: view() }
      }
    }
    if (a === 'desktop' && !id) {
      if (method === 'GET') return { status: 200, body: { allowed_browsers: service.allowedBrowsers() } }
      if (method === 'PUT') {
        const b = await body()
        try {
          return { status: 200, body: { allowed_browsers: await service.setAllowedBrowsers(b.allowed_browsers) } }
        } catch (e) {
          throw invalid(e instanceof Error ? e.message : 'allowed_browsers is not valid')
        }
      }
    }
    throw new HttpError(404, 'not_found', 'route not found')
  }

  function authorized(req: http.IncomingMessage): boolean {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')
    if (!m) return false
    const digest = createHash('sha256').update(m[1]!).digest()
    return keyHashes.some((h) => h.length === digest.length && timingSafeEqual(h, digest))
  }

  /** Who a session is: whose sandboxes it opens (nobody's for an admin without `adminOwner`), and what it may do besides. */
  interface Person { owner: string | null; role: Role; may?: KeyLimits }

  /** The key a presented token is, as a session remembers it, with who that is. */
  async function identify(token: string): Promise<Person & { key: string } | undefined> {
    const digest = createHash('sha256').update(token).digest()
    if (adminHashes.some((h) => h.length === digest.length && timingSafeEqual(h, digest))) return { owner: config.adminOwner, key: keyId('admin', digest), role: 'admin' }
    const bound = await ownerKeys.find(token)
    if (bound) return { owner: bound.owner, key: bound.id, role: 'user', ...(bound.may ? { may: bound.may } : {}) }
    if (config.defaultOwner !== null && keyHashes.some((h) => timingSafeEqual(h, digest))) return { owner: config.defaultOwner, key: keyId('service', digest), role: 'user' }
    return undefined
  }
  const keyId = (kind: 'service' | 'admin', digest: Buffer) => `${kind}:${digest.toString('hex').slice(0, 16)}`

  /** Who the page's session is, while the key it was opened with is still good. */
  async function personOf(req: http.IncomingMessage): Promise<Person | undefined> {
    const s = sessions.read(req)
    if (!s) return undefined
    const admin = s.key.startsWith('admin:')
    const bound = (await ownerKeys.list()).find((k) => k.id === s.key && k.owner === s.owner)
    const good = admin || s.key.startsWith('service:')
      ? (admin ? config.adminOwner : config.defaultOwner) === s.owner && (admin ? adminHashes : keyHashes).some((h) => keyId(admin ? 'admin' : 'service', h) === s.key)
      : bound !== undefined
    return good ? { owner: s.owner, role: admin ? 'admin' : 'user', ...(bound?.may ? { may: bound.may } : {}) } : undefined
  }

  /** Whose request this is: a service key names its owner, an owner's key is its owner, and so is the page's cookie. */
  async function ownerOf(req: http.IncomingMessage, path: string, upgrade = false): Promise<{ owner: string; cookie: boolean; service?: boolean; by: CameWith; may?: KeyLimits; name: string }> {
    if (authorized(req)) {
      const named = req.headers['x-agentry-owner'] ?? config.defaultOwner
      if (typeof named !== 'string' || !named.trim()) throw new HttpError(400, 'owner_required', 'X-Agentry-Owner is required')
      if (named.trim() === POOL_OWNER) throw new HttpError(400, 'owner_required', 'that owner name is reserved')
      return { owner: named.trim(), cookie: false, service: true, by: {}, name: 'Service key' }
    }
    const token = bearerOf(req)
    // A key that was sent and is wrong is never replaced by the cookie.
    const bound = token === undefined ? undefined : await ownerKeys.find(token)
    const person = token === undefined ? await personOf(req) : undefined
    const owner = token === undefined ? person?.owner : bound?.owner
    if (owner === undefined || owner === null) throw new HttpError(401, 'unauthorized', 'a valid API key is required')
    const refused = token === undefined ? mayUse(req, path, upgrade) : undefined
    if (refused) throw new HttpError(403, 'forbidden', refused)
    const s = token === undefined ? sessions.read(req) : undefined
    const may = token === undefined ? person?.may : bound?.may
    const name = bound?.name ?? (await ownerKeys.list()).find((k) => k.id === s?.key)?.name ?? (person?.role === 'admin' ? 'Admin key' : 'Service key')
    return { owner, ...(may ? { may } : {}), name, cookie: token === undefined, by: s ? { key: s.key, session: s.id, until: s.until } : bound ? { key: bound.id } : {} }
  }

  const name = (body: Record<string, unknown>): string => {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 200) throw invalid('name is required (1-200 characters)')
    return body.name.trim()
  }

  async function dispatch(method: string, path: string, ctx: Ctx, query: URLSearchParams): Promise<Result> {
    const seg = path.split('/').filter(Boolean)
    if (seg[0] !== 'v1') throw new HttpError(404, 'not_found', 'route not found')
    const [, a, id, action, ...rest] = seg
    if (a === 'limits' && !id && method === 'GET') {
      // Agentry asks here whether chats can run: they need its helper copied into the sandbox.
      const chats = config.dshRuntimeImage !== '' && places.list().find((p) => p.isDefault)?.kind !== 'this-computer'
      return { status: 200, body: { object: 'limits', ...(await service.ownerUsage(ctx.owner)), chat_helper: chats ? 'ready' : 'missing' } }
    }
    // Whose key this is: a client shows it, and refuses one that does not fit.
    if (a === 'me' && !id && method === 'GET') {
      return { status: 200, body: { object: 'key', kind: ctx.service ? 'service' : 'access', owner: ctx.service ? null : ctx.owner, may: ctx.may ?? null } }
    }
    // Access keys for the owner a service key names. It could already do all that these can.
    if (a === 'keys' && !action) {
      if (!ctx.service) throw new HttpError(403, 'forbidden', 'only a service key makes keys')
      const own = async () => (await ownerKeys.list()).filter((k) => k.owner === ctx.owner)
      if (!id && method === 'GET') return { status: 200, body: list((await own()).map(keyToWire)) }
      if (!id && method === 'POST') {
        const b = await ctx.body()
        if ((await own()).length >= MOST_KEYS) throw new HttpError(409, 'too_many_keys', `at most ${MOST_KEYS} keys for one user`)
        const { record, key } = await ownerKeys.create(name(b), ctx.owner, limitsFromWire(b.may))
        return { status: 201, body: { ...keyToWire(record), key, address: config.publicUrl } }
      }
      if (id && method === 'DELETE') {
        if (!(await own()).some((k) => k.id === id)) throw new NotFoundError('key')
        await ownerKeys.revoke(id)
        guests.endKey(id)
        return { status: 200, body: { id, object: 'owner_key.deleted', deleted: true } }
      }
    }
    if (a === 'backends' && !id && method === 'GET') {
      const out = await Promise.all(places.list().filter((p) => p.enabled).map(async (p) => {
        const probed = await p.probe()
        const info = probed.ok && p.driver.describeImage ? await p.driver.describeImage(config.defaultImage).catch(() => undefined) : undefined
        const gpus = probed.ok && probed.gpus && probed.gpus.length > 0 ? probed.gpus : p.gpus
        return {
          id: p.id, name: p.name, default: p.isDefault, kind: p.kind, available: probed.ok, ...(probed.ok ? { version: probed.version, ...(probed.asleep ? { asleep: true } : {}) } : { reason: probed.reason }),
          ...(gpus.length > 0 ? { gpus: gpusWire(gpus) } : {}), capabilities: capabilitiesOf(p.driver, probed), snapshots: service.snapshotLevels(p.id),
          default_image: { name: config.defaultImage, ...(info ?? {}) },
        }
      }))
      return { status: 200, body: list(out) }
    }
    if (a === 'activity' && !id && method === 'GET') {
      const limit = Number(query.get('limit') ?? 100)
      const before = query.get('before') ?? undefined
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw invalid('limit must be a whole number from 1 to 500')
      if (before !== undefined && !/^act_[0-9a-z]{1,40}$/.test(before)) throw invalid('before must be the id of an entry')
      const found = await activity.list(ctx.owner, { limit, ...(before ? { before } : {}) })
      return { status: 200, body: list(found.map(({ owner: _o, at, ...e }) => ({ ...e, object: 'activity', at: sec(at) }))) }
    }
    if (a === 'computers') {
      if (!id && method === 'GET') return { status: 200, body: list((await computers.list(ctx.owner)).map(({ screens, ...c }) => ({ ...c, ...(screens && ctx.service ? { screens } : {}), windows: c.windows.filter((w) => mayWindow(ctx.may, computers.programOf(c.id, w.id) ?? w.app)) }))) }
      if (id === 'codes' && !action && method === 'POST') {
        const { code, expiresAt } = computers.newCode(ctx.owner)
        return { status: 201, body: { object: 'computer.code', code, expires_at: sec(expiresAt), address: config.publicUrl } }
      }
      if (id && !action && method === 'DELETE') {
        await computers.remove(ctx.owner, id)
        return { status: 204 }
      }
      if (id && action === 'stop' && rest.length === 0 && method === 'POST') {
        await computers.stop(ctx.owner, id)
        return { status: 204 }
      }
      if (id && action === 'apps' && rest.length === 0 && (method === 'GET' || method === 'POST')) {
        const apps = (await computers.apps(ctx.owner, id)).filter((x) => mayWindow(ctx.may, x.app))
        if (method === 'GET') return { status: 200, body: list(apps.map((x) => ({ object: 'computer.app', ...x }))) }
        const { app } = await ctx.body()
        if (typeof app !== 'string' || !app.trim() || app.length > 100) throw new HttpError(400, 'invalid_request', 'app must be the name of a program')
        if (ctx.may?.apps && !apps.some((x) => x.name.toLowerCase() === app.trim().toLowerCase())) throw new HttpError(403, 'forbidden', 'This key is not for that program.')
        // Only Agentry, with the service's own key, may say that it asked; everybody else is asked about on that computer.
        return { status: 200, body: list(await computers.openApp(ctx.owner, id, app.trim(), ctx.service && ctx.req.headers['x-agentry-asked'] === 'yes')) }
      }
      if (id && action === 'windows' && rest.length === 2 && rest[1] === 'act' && method === 'POST') {
        const { do: what, ...given } = await ctx.body()
        if (!ACTIONS.some((x) => x === what)) throw new HttpError(400, 'invalid_request', `do must be one of ${ACTIONS.join(', ')}`)
        if (!mayWindow(ctx.may, computers.programOf(id, rest[0]!) ?? '')) throw new ComputerNotFound('window not found')
        return { status: 200, body: { object: 'computer.window', id: rest[0], ...(await computers.act(ctx.owner, id, rest[0]!, { ...given, do: what })) } }
      }
    }
    if (a === 'sandboxes') {
      if (!id) {
        if (method === 'GET') return { status: 200, body: list((await service.list(ctx.owner)).map((r) => wire(r))) }
        if (method === 'POST') {
          const body = await ctx.body()
          const templateId = body.template_id
          if (templateId !== undefined && typeof templateId !== 'string') throw invalid('template_id must be a string')
          const workspacePath = workspacePathFromWire(body.workspace_path)
          const profileKey = profileKeyFromWire(body.profile_key)
          const template = { ...templateFromWire(body.template), ...(workspacePath ? { workspacePath } : {}), ...(profileKey ? { profileKey } : {}) }
          const place = body.place === undefined ? undefined : placeIdFromWire(body.place, 'place')
          const snapshot = body.snapshot === undefined ? undefined : snapshotIdFromWire(body.snapshot, 'snapshot')
          const r = await service.create(ctx.owner, { name: name(body), ...(templateId ? { templateId } : {}), ...(place ? { place } : {}), ...(snapshot ? { snapshot } : {}), template })
          return { status: 201, body: wire(r) }
        }
      } else if (!action) {
        if (method === 'GET') return { status: 200, body: wire(await service.get(ctx.owner, id)) }
        if (method === 'DELETE') {
          await service.destroy(ctx.owner, id)
          return { status: 204 }
        }
      } else if (method === 'GET' && action === 'network-log' && rest.length === 0) {
        const number = (key: string): number | undefined => {
          const v = query.get(key)
          if (v === null || v === '') return undefined
          if (!/^\d+$/.test(v)) throw invalid(`${key} must be a whole number`)
          return Number(v)
        }
        const group = query.get('group')
        if (group !== null && group !== 'host') throw invalid("group must be 'host'")
        const limit = Math.min(Math.max(number('limit') ?? 200, 1), 5000)
        const sinceRaw = query.get('since')
        // Epoch seconds or an ISO time.
        const since = sinceRaw === null || sinceRaw === '' ? undefined : /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : Date.parse(sinceRaw) / 1000
        if (since !== undefined && Number.isNaN(since)) throw invalid('since must be epoch seconds or an ISO time')
        const log = await service.networkLog(ctx.owner, id, { limit, ...(since !== undefined ? { since: since * 1000 } : {}), ...(group ? { group: 'host' as const } : {}) })
        return { status: 200, body: { object: 'list', logged: log.logged, data: log.data } }
      } else if (method === 'GET' && action === 'screen' && rest.length === 0) {
        const png = await pictures(ctx.owner, id)
        if (!png) throw new HttpError(409, 'no_picture', 'there is no picture of its screen now')
        ctx.res.writeHead(200, { ...INERT, 'content-type': 'image/png', 'content-length': png.length, 'cache-control': 'no-store' })
        ctx.res.end(png)
        return 'handled'
      } else if (method === 'POST' && action === 'check' && rest.length === 0) {
        const r = await service.get(ctx.owner, id)
        await places.get(r.backend)?.probe({ fresh: true })
        return { status: 200, body: wire(r) }
      } else if (method === 'PUT' && action === 'keep-running' && rest.length === 0) {
        const { on } = await ctx.body()
        if (typeof on !== 'boolean') throw invalid('on must be true or false')
        return { status: 200, body: wire(await service.keepRunning(ctx.owner, id, on)) }
      } else if (method === 'POST' && action === 'brain' && rest.length === 0) {
        const b = await ctx.body()
        if (!isBrain(b.id, b.version)) throw invalid('send id (claude-code) and version (such as 2.1.332)')
        return { status: 200, body: { object: 'brain', path: await service.prepareBrain(ctx.owner, id, { id: b.id as string, version: b.version as string }) ?? null } }
      } else if (method === 'PUT' && action === 'desktop-browser' && rest.length === 0) {
        const b = await ctx.body()
        if (b.browser !== undefined && (typeof b.browser !== 'string' || !(DESKTOP_BROWSERS as readonly string[]).includes(b.browser))) throw invalid(`browser must be one of ${DESKTOP_BROWSERS.join(', ')}`)
        if (b.firefox !== undefined && typeof b.firefox !== 'boolean') throw invalid('firefox must be true or false')
        if (b.browser === undefined && b.firefox === undefined) throw invalid('send browser or firefox')
        return { status: 200, body: wire(await service.chooseDesktopBrowser(ctx.owner, id, { ...(b.browser !== undefined ? { browser: b.browser as DesktopBrowser } : {}), ...(b.firefox !== undefined ? { firefox: b.firefox } : {}) })) }
      } else if (method === 'PUT' && action === 'network' && rest.length === 0) {
        const b = await ctx.body()
        const net = b.network
        if (net !== undefined && net !== 'open' && net !== 'sites' && net !== 'off') throw invalid("network must be 'open', 'sites' or 'off'")
        let allowedSites: string[] | undefined
        if (b.allowed_sites !== undefined) {
          if (!isStringArray(b.allowed_sites)) throw invalid('allowed_sites must be a list of strings')
          try { allowedSites = normalizeSites(b.allowed_sites) } catch (e) { throw invalid(`allowed_sites ${e instanceof Error ? e.message : 'is not valid'}`) }
        }
        if (net === undefined && allowedSites === undefined) throw invalid('send network or allowed_sites')
        return { status: 200, body: wire(await service.setNetwork(ctx.owner, id, { ...(net !== undefined ? { network: net } : {}), ...(allowedSites !== undefined ? { allowedSites } : {}) })) }
      } else if (action === 'envd') {
        await relay(service, ctx.owner, id, rest.join('/'), ctx.req, ctx.res)
        return 'handled'
      } else if (action === 'ports') {
        if (!/^[1-9]\d{0,4}$/.test(rest[0] ?? '') || Number(rest[0]) > 65535) throw invalid('port must be a number from 1 to 65535')
        await proxyPort(service, ctx.owner, id, Number(rest[0]), rest.slice(1).join('/'), ctx.req, ctx.res)
        return 'handled'
      } else if (method === 'POST' && action === 'snapshots' && rest.length === 0) {
        return { status: 202, body: snapshotToWire(await service.snapshot(ctx.owner, id, snapshotInputFromWire(await ctx.body()))) }
      } else if (method === 'POST' && action === 'restore' && rest.length === 0) {
        const snapshot = snapshotIdFromWire((await ctx.body()).snapshot, 'snapshot')
        return { status: 200, body: wire(await service.restore(ctx.owner, id, snapshot)) }
      } else if (method === 'POST' && (action === 'start' || action === 'stop' || action === 'reset') && rest.length === 0) {
        if (action === 'start') return { status: 200, body: wire(await service.start(ctx.owner, id)) }
        if (action === 'stop') return { status: 200, body: wire(await service.stop(ctx.owner, id)) }
        const body = await ctx.body()
        if (body.keep_workspace !== undefined && typeof body.keep_workspace !== 'boolean') throw invalid('keep_workspace must be true or false')
        return { status: 200, body: wire(await service.reset(ctx.owner, id, { keepWorkspace: body.keep_workspace !== false })) }
      }
    }
    if (a === 'snapshots' && id === 'import' && !action && method === 'POST') {
      const queryName = query.get('name')
      if (queryName !== null && queryName.length > 200) throw invalid('name must be at most 200 characters')
      const len = ctx.req.headers['content-length']
      const contentLength = typeof len === 'string' && /^\d+$/.test(len) ? Number(len) : undefined
      try {
        const rec = await service.importSnapshot(ctx.owner, ctx.req, { ...(queryName ? { name: queryName } : {}), ...(contentLength !== undefined ? { contentLength } : {}) })
        return { status: 201, body: snapshotToWire(rec) }
      } catch (e) {
        if (e instanceof ArchiveError && e.tooLarge) ctx.res.setHeader('connection', 'close')
        throw e
      }
    }
    if (a === 'snapshots' && id && action === 'download' && rest.length === 0 && method === 'GET') {
      const d = await service.snapshotDownload(ctx.owner, id)
      const safe = (d.name.replace(/[^A-Za-z0-9._ -]+/g, '_').trim() || 'snapshot').slice(0, 100)
      ctx.res.writeHead(200, {
        'content-type': 'application/gzip',
        'content-length': String(d.sizeBytes),
        'content-disposition': `attachment; filename="${safe}.tar.gz"; filename*=UTF-8''${encodeURIComponent(d.name.slice(0, 100))}.tar.gz`,
        'cache-control': 'no-store',
      })
      await pipeline(createReadStream(d.file), ctx.res).catch(() => {})
      return 'handled'
    }
    if (a === 'snapshots' && !action) {
      if (!id && method === 'GET') {
        const sandbox = query.get('sandbox')
        return { status: 200, body: list((await service.listSnapshots(ctx.owner, sandbox ? { sandboxId: sandbox } : {})).map(snapshotToWire)) }
      }
      if (id && method === 'GET') return { status: 200, body: snapshotToWire(await service.getSnapshot(ctx.owner, id)) }
      if (id && method === 'DELETE') {
        await service.deleteSnapshot(ctx.owner, id)
        return { status: 204 }
      }
    }
    if (a === 'templates' && !action) {
      if (!id) {
        if (method === 'GET') return { status: 200, body: list((await store.templates.list(ctx.owner)).map(templateRecordToWire)) }
        if (method === 'POST') {
          const body = await ctx.body()
          const t = Date.now()
          const record: TemplateRecord = { id: `tpl_${randomBytes(16).toString('hex')}`, owner: ctx.owner, name: name(body), spec: templateFromWire(body.spec), createdAt: t, updatedAt: t }
          await store.templates.insert(record)
          return { status: 201, body: templateRecordToWire(record) }
        }
      } else {
        if (method === 'GET') {
          const t = await store.templates.get(id, ctx.owner)
          if (!t) throw new NotFoundError('template')
          return { status: 200, body: templateRecordToWire(t) }
        }
        if (method === 'PUT') {
          const body = await ctx.body()
          const patch = { ...(body.name !== undefined ? { name: name(body) } : {}), ...(body.spec !== undefined ? { spec: templateFromWire(body.spec) } : {}), updatedAt: Date.now() }
          const t = await store.templates.update(id, ctx.owner, patch)
          if (!t) throw new NotFoundError('template')
          // Running sandboxes made from it pick up a changed list of allowed sites within seconds.
          if (body.spec !== undefined) await service.templateChanged(ctx.owner, t.id, t.spec).catch(() => {})
          return { status: 200, body: templateRecordToWire(t) }
        }
        if (method === 'DELETE') {
          if (!(await store.templates.delete(id, ctx.owner))) throw new NotFoundError('template')
          return { status: 204 }
        }
      }
    }
    throw new HttpError(404, 'not_found', 'route not found')
  }

  /** Sets the headers over whatever the sandbox sent, at the moment they are written. */
  const makeInert = (res: http.ServerResponse) => {
    const write = res.writeHead.bind(res) as (status: number, headers?: http.OutgoingHttpHeaders) => http.ServerResponse
    res.writeHead = ((status: number, headers: http.OutgoingHttpHeaders = {}) => {
      const { 'set-cookie': _never, 'content-security-policy': _theirs, 'x-content-type-options': _also, ...rest } = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
      return write(status, { ...rest, ...INERT })
    }) as typeof res.writeHead
  }

  const send = (res: http.ServerResponse, status: number, body?: unknown) => {
    if (res.headersSent) return
    if (body === undefined) {
      res.writeHead(status)
      res.end()
      return
    }
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const fail = (res: http.ServerResponse, status: number, code: string, message: string) => send(res, status, { error: { code, message } })

  const urlOf = (req: http.IncomingMessage): URL | undefined => {
    // `//` is a valid request line, but no address.
    try { return new URL(req.url ?? '/', 'http://localhost') } catch { return undefined }
  }
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = urlOf(req)
      if (!url) return fail(res, 400, 'invalid_request', 'not an address')
      const method = req.method ?? 'GET'
      let noted: Parameters<typeof activity.add>[0] | undefined
      try {
        if (url.pathname === '/v1/health' && method === 'GET') return send(res, 200, { ok: true })
        if ((url.pathname === '/admin' || url.pathname === '/admin/') && method === 'GET') {
          // It was a page of its own once.
          res.writeHead(302, { location: '/#/overview' })
          return res.end()
        }
        if (method === 'GET' && page(url.pathname, res)) return
        if (url.pathname === '/v1/session') {
          if (method === 'GET') {
            const person = await personOf(req)
            return person === undefined ? fail(res, 401, 'unauthorized', 'not signed in') : send(res, 200, { object: 'session', ...person })
          }
          if (!sameOrigin(req)) return fail(res, 403, 'forbidden', 'this must come from the page itself')
          if (method === 'POST') {
            const { key } = await readJson(req)
            const who = typeof key === 'string' ? await identify(key.trim()) : undefined
            if (!who) return fail(res, 401, 'unauthorized', 'That key does not work here. Use the admin key, or an access key.')
            guests.endSession(sessions.read(req)?.id)
            res.setHeader('set-cookie', sessions.open(who.owner, who.key, overHttps(req)))
            return send(res, 200, { object: 'session', owner: who.owner, role: who.role })
          }
          if (method === 'DELETE') {
            guests.endSession(sessions.read(req)?.id)
            res.setHeader('set-cookie', sessions.end(overHttps(req)))
            return send(res, 204)
          }
        }
        if (url.pathname.startsWith('/v1/admin/')) {
          if (adminHashes.length === 0) return fail(res, 404, 'not_found', 'the admin surface is off (set AGENTRY_SANDBOX_ADMIN_KEYS)')
          // A key that was sent and is wrong is never replaced by the cookie.
          if (bearerOf(req) !== undefined ? !adminAuthorized(req) : (await personOf(req))?.role !== 'admin') return fail(res, 401, 'unauthorized', 'a valid admin key is required')
          const refused = bearerOf(req) === undefined ? mayUse(req, url.pathname) : undefined
          if (refused) return fail(res, 403, 'forbidden', refused)
          let adminBody: Promise<Record<string, unknown>> | undefined
          const result = await dispatchAdmin(method, url.pathname, () => (adminBody ??= readJson(req)), url.searchParams)
          return send(res, result.status, result.body)
        }
        if (url.pathname === '/v1/computers/link' && method === 'POST') {
          // The code says whose computer it becomes.
          const { code, name: given } = await readJson(req)
          const { record, key } = await computers.redeem(code, given)
          return send(res, 201, { object: 'computer', id: record.id, name: record.name, key })
        }
        const token = bearerOf(req)
        if (url.pathname === '/mcp') {
          // The MCP endpoint needs to know whose sandboxes and computers the tools touch: from an owner-bound key, or from the API key with X-Agentry-Owner (or a default owner).
          if (token === undefined || ((await ownerKeys.ownerOf(token)) === undefined && !(authorized(req) && (config.defaultOwner !== null || req.headers['x-agentry-owner'] !== undefined)))) {
            res.setHeader('www-authenticate', 'Bearer')
            return fail(res, 401, 'unauthorized', 'a valid access key is required (create one under Access keys on the page)')
          }
          let mcpBody: Promise<Record<string, unknown>> | undefined
          const { owner, may, name: by } = await ownerOf(req, url.pathname)
          return await handleMcp(req, res, { key: token, owner, inner, ...(may ? { may } : {}) }, () => (mcpBody ??= readJson(req)), config.publicUrl, (tool, args, problem) => {
            const what = describedTool(tool, args)
            if (what) activity.add({ owner, by, via: 'mcp', ...what, ...(problem ? { problem } : {}) })
          })
        }
        const { owner, cookie, by, may, name: byName } = await ownerOf(req, url.pathname)
        // As `dispatch` reads it: without empty parts, so that `/act/` is not another thing than `/act`.
        const path = `/${url.pathname.split('/').filter(Boolean).join('/')}`
        const acts = /^\/v1\/computers\/([^/]+)\/windows\/([^/]+)\/act$/.exec(path)
        if (!acts && req.headers['x-agentry-inner'] === inner) noted = undefined
        else {
          const what = described(method, url.pathname)
          if (what) noted = { owner, by: byName, via: cookie ? 'page' : 'api', ...what }
        }
        if (/^\/v1\/sandboxes\/[^/]+\/(?:ports|envd)\//.test(path)) {
          // A picture stream or a command can go on for hours.
          guests.add(res, by)
          // What a sandbox answers must stay inert in the page's address.
          if (cookie) makeInert(res)
        }
        let parsed: Promise<Record<string, unknown>> | undefined
        const body = () => (parsed ??= readJson(req))
        const what = acts ? (await body()).do : undefined
        if (acts) noted = { owner, by: byName, via: req.headers['x-agentry-inner'] === inner ? 'mcp' : cookie ? 'page' : 'api', did: DID[String(what)] ?? 'Asked for something unknown', on: computers.nameOf(owner, acts[1]!, acts[2]!) ?? 'A window that is not shared' }
        const no = refusedBy(may, method, url.pathname, ONLY_LOOKS.has(what))
        if (no) throw new HttpError(403, 'forbidden', no)
        const result = await dispatch(method, url.pathname, { owner, service: authorized(req), ...(may ? { may } : {}), body, req, res }, url.searchParams)
        if (noted) activity.add(noted)
        if (result !== 'handled') send(res, result.status, result.body)
      } catch (e) {
        // Only our own words: what a program or a provider says may hold anything.
        if (noted) activity.add({ ...noted, problem: e instanceof HttpError || e instanceof NotDone || e instanceof LimitError || e instanceof QuotaExceededError ? e.message.slice(0, 200) : 'It did not work.' })
        if (e instanceof HttpError) return fail(res, e.status, e.code, e.message)
        if (e instanceof NotFoundError || e instanceof ComputerNotFound) return fail(res, 404, 'not_found', e.message)
        if (e instanceof CodeRefused) return fail(res, e.wait ? 429 : 403, e.wait ? 'too_many_tries' : 'code_refused', e.message)
        if (e instanceof NotDone) return fail(res, 409, 'not_done', e.message)
        if (e instanceof TooManyComputers) return fail(res, 429, 'quota_exceeded', e.message)
        if (e instanceof PlaceUnavailableError) return fail(res, 503, 'place_unavailable', e.message)
        if (e instanceof HostKeyChangedError) return fail(res, 409, 'place_host_key_changed', e.message)
        if (e instanceof PlaceInUseError) return fail(res, 409, 'place_in_use', e.message)
        if (e instanceof PlaceDisabledError) return fail(res, 409, 'place_disabled', e.message)
        if (e instanceof GpuUnavailableError) return fail(res, 409, 'gpu_unavailable', e.message)
        if (e instanceof QuotaExceededError) return fail(res, 429, 'quota_exceeded', e.message)
        if (e instanceof PortPreviewUnsupportedError) return fail(res, 501, 'port_preview_unsupported', e.message)
        if (e instanceof SnapshotsOffError) return fail(res, 400, 'snapshots_off', e.message)
        if (e instanceof SnapshotNotReadyError) return fail(res, 409, 'snapshot_not_ready', e.message)
        if (e instanceof ArchiveError) return fail(res, e.tooLarge ? 413 : 400, 'invalid_request', e.message)
        if (e instanceof LimitError) return fail(res, 400, 'invalid_request', e.message)
        const msg = e instanceof Error ? e.message : String(e)
        if (/sandbox/.test(url.pathname)) return fail(res, 409, 'sandbox_failed', msg)
        fail(res, 500, 'internal', msg)
      }
    })()
  })

  // WebSockets: a computer of a person, one of its windows, and the port proxy, with the same checks as the HTTP routes.
  server.on('upgrade', (req, socket, head) => {
    // It may be gone before anybody has taken it over.
    socket.on('error', () => {})
    void (async () => {
      const url = urlOf(req)
      if (!url) return rejectUpgrade(socket, 400, 'invalid_request', 'not an address')
      if (url.pathname === '/v1/computers/socket') {
        const known = await computers.accept(bearerOf(req), req, socket, head).catch(() => undefined)
        if (known === false) rejectUpgrade(socket, 401, 'unauthorized', 'this computer is not connected any more; use a new code')
        else if (known === undefined) rejectUpgrade(socket, 503, 'unavailable', 'try again')
        return
      }
      const view = /^\/v1\/computers\/(cmp_[0-9a-f]+)\/windows\/(win_[a-z0-9]+)\/(live|control)$/.exec(url.pathname)
      if (view) {
        try {
          const { owner, by, may, cookie, service: whole, name } = await ownerOf(req, url.pathname, true)
          const hands = view[3] === 'control'
          // From this page, or from the page of an app that holds the service key (Agentry). Never with an access key, which
          // agents use. The person at that computer has the last word in both cases.
          if (hands && !cookie && !whole) return rejectUpgrade(socket, 403, 'forbidden', 'control by hand is for the page only')
          const no = refusedBy(may, 'GET', url.pathname, !hands)
          if (no) return rejectUpgrade(socket, 403, 'forbidden', no)
          if (!mayWindow(may, computers.programOf(view[1]!, view[2]!) ?? '')) throw new ComputerNotFound('window not found')
          guests.add(socket, by)
          if (!hands) return void (await computers.watch(owner, view[1]!, view[2]!, cookie || whole === true, req, socket, head))
          const on = computers.nameOf(owner, view[1]!, view[2]!)
          await computers.control(owner, view[1]!, view[2]!, req, socket, head)
          activity.add({ owner, by: name, via: cookie ? 'page' : 'api', did: 'Asked for control by hand', ...(on ? { on } : {}) })
        } catch (e) {
          if (e instanceof NotDone) return rejectUpgrade(socket, 409, 'not_done', e.message)
          if (e instanceof HttpError) return rejectUpgrade(socket, e.status, e.code, e.message)
          rejectUpgrade(socket, 404, 'not_found', e instanceof Error ? e.message : String(e))
        }
        return
      }
      const m = /^\/v1\/sandboxes\/([^/]+)\/ports\/(\d+)(?:\/|$)/.exec(url.pathname)
      const port = Number(m?.[2])
      if (!m || port < 1 || port > 65535) return rejectUpgrade(socket, 404, 'not_found', 'nothing here accepts upgrades')
      try {
        const { owner, by, may } = await ownerOf(req, url.pathname, true)
        const no = refusedBy(may, 'GET', url.pathname)
        if (no) return rejectUpgrade(socket, 403, 'forbidden', no)
        guests.add(socket, by)
        await upgradePort(service, owner, decodeURIComponent(m[1]!), port, req, socket, head)
      } catch (e) {
        if (e instanceof HttpError) return rejectUpgrade(socket, e.status, e.code, e.message)
        if (e instanceof NotFoundError) return rejectUpgrade(socket, 404, 'not_found', e.message)
        if (e instanceof PlaceUnavailableError) return rejectUpgrade(socket, 503, 'place_unavailable', e.message)
        if (e instanceof PortPreviewUnsupportedError) return rejectUpgrade(socket, 501, 'port_preview_unsupported', e.message)
        rejectUpgrade(socket, 409, 'sandbox_failed', e instanceof Error ? e.message : String(e))
      }
    })()
  })
  // `close` waits for every connection, and these do not end by themselves.
  const close = server.close.bind(server)
  server.close = (done) => {
    computers.close()
    return close(done)
  }
  return server
}
