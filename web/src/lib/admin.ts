// What only a session with the admin key may ask.
import {
  call,
  type KeyLimits,
  type NetworkLog,
  type Sandbox,
  type Snapshot,
} from "@/lib/api"

export interface Overview {
  backend: {
    kind: string
    available: boolean
    version?: string
    reason?: string
    default_image: { name: string; runtimes?: Record<string, string> }
  }
  config: {
    runtime: string
    egress: boolean
    idle_stop_minutes: number
    default_resources: { cpus: number; memory_mb: number; pids: number }
  }
  counts: Record<
    "total" | "running" | "stopped" | "provisioning" | "failed" | "owners",
    number
  >
}
export type OwnedSandbox = Sandbox & {
  owner: string
  created_at: number
  last_used_at: number | null
}
export type OwnedSnapshot = Snapshot & { owner: string }
export interface AdminPlace {
  id: string
  name: string
  kind: string
  enabled: boolean
  default: boolean
  available: boolean
  reason?: string
  max_running: number | null
  sandboxes: number
  gpus?: { count: number; models: string[] }
  config: Record<string, unknown>
  /** Its machine is off until a sandbox there starts. */
  asleep?: true
}
export interface AccessKey {
  id: string
  name: string
  owner: string
  created_at: number
  /** Nothing is everything. */
  may: KeyLimits | null
}
export type LimitName =
  | "maxPerOwner"
  | "maxRunningPerOwner"
  | "maxTotal"
  | "maxRunningTotal"
  | "maxCreatesPerHour"
  | "maxCpus"
  | "maxMemoryMb"
export type OwnerLimits = Partial<
  Record<"maxPerOwner" | "maxRunningPerOwner" | "maxCreatesPerHour", number>
>
export type LimitSet = Record<LimitName, number> & {
  owners?: Record<string, OwnerLimits>
}
export interface Limits {
  limits: LimitSet
  defaults: LimitSet
  overrides: Partial<LimitSet>
}

const at = (what: string, id: string) =>
  `/admin/${what}/${encodeURIComponent(id)}`
const list = async <T>(what: string) =>
  (await call<{ data: T[] }>("GET", `/admin/${what}`)).data

export const admin = {
  overview: () => call<Overview>("GET", "/admin/overview"),
  sandboxes: () => list<OwnedSandbox>("sandboxes"),
  act: (id: string, action: "start" | "stop") =>
    call("POST", `${at("sandboxes", id)}/${action}`),
  removeSandbox: (id: string, force = false) =>
    call("DELETE", at("sandboxes", id) + (force ? "?force=true" : "")),
  sites: (id: string) =>
    call<NetworkLog>(
      "GET",
      `${at("sandboxes", id)}/network-log?group=host&limit=500`
    ),
  snapshots: () => list<OwnedSnapshot>("snapshots"),
  removeSnapshot: (id: string) => call("DELETE", at("snapshots", id)),
  places: () => list<AdminPlace>("places"),
  testPlace: (body: unknown) =>
    call<{
      ok: boolean
      reason?: string
      host_key?: string
      gpus?: AdminPlace["gpus"]
    }>("POST", "/admin/places/test", body),
  addPlace: (body: unknown) => call("POST", "/admin/places", body),
  changePlace: (id: string, body: unknown) =>
    call("PUT", at("places", id), body),
  removePlace: (id: string) => call("DELETE", at("places", id)),
  keys: () => list<AccessKey>("keys"),
  addKey: (name: string, owner: string, may: KeyLimits | null) =>
    call<AccessKey & { key: string }>("POST", "/admin/keys", {
      name,
      owner,
      may,
    }),
  limitKey: (id: string, may: KeyLimits | null) =>
    call<AccessKey>("PUT", at("keys", id), { may }),
  removeKey: (id: string) => call("DELETE", at("keys", id)),
  limits: () => call<Limits>("GET", "/admin/limits"),
  saveLimits: (overrides: Partial<LimitSet>) =>
    call<Limits>("PUT", "/admin/limits", { overrides }),
  resetLimits: () => call<Limits>("DELETE", "/admin/limits"),
}
