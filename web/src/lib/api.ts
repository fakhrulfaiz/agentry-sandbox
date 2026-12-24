// Everything the page asks of the service. The cookie of the session goes along by itself.
import { createClient, type Interceptor } from "@connectrpc/connect"
import { createConnectTransport } from "@connectrpc/connect-web"

import { Filesystem } from "../../../src/envd/gen/filesystem/filesystem_pb"
import { Process } from "../../../src/envd/gen/process/process_pb"

export type State =
  "provisioning" | "running" | "stopped" | "failed" | "deleting"

/** What holds a sandbox. Null: only the provider knows. */
export type RunsIn = "container" | "gvisor" | "vm" | "host"

export interface Sandbox {
  id: string
  name: string
  place: string
  state: State
  image: string
  workspace_path: string
  runs_in: RunsIn | null
  error: string | null
  keep_running: boolean
  /** Frozen while nobody uses it. Using it wakes it. */
  asleep?: true
  /** Its computer does not answer: `state` is only what was last known. */
  unreachable?: { place: string; reason: string; last_seen_at: number | null }
  progress?: { stage: string; step?: number; steps?: number; detail?: string }
}

export const STATES: Record<State, string> = {
  provisioning: "Being made",
  running: "Running",
  stopped: "Stopped",
  failed: "Failed",
  deleting: "Being deleted",
}

/** Who is signed in. `owner` is null for an admin who has no sandboxes of their own. */
/** What a key may do. Without it, everything its user may. */
export interface KeyLimits {
  sandboxes: boolean
  computers: "no" | "look" | "use"
  /** Only windows of these programs. */
  apps?: string[]
}

export interface Session {
  owner: string | null
  role: "user" | "admin"
  may?: KeyLimits
}

export interface ActivityEntry {
  id: string
  at: number
  by: string
  via: "page" | "mcp" | "api"
  did: string
  on?: string
  problem?: string
}

export interface Snapshot {
  id: string
  name: string
  sandbox_id: string | null
  level: string
  state: "saving" | "ready" | "failed"
  error: string | null
  size_bytes: number | null
  place: string
  created_at: number
}

export interface Site {
  host: string
  count: number
  last_at: number | string | null
  allowed: boolean
}
export interface NetworkLog {
  logged: boolean
  data: Site[]
}

interface Used {
  used: number
  max: number
}
export interface Usage {
  sandboxes: Used
  running: Used
  creates_last_hour: Used
  max_cpus: number
  max_memory_mb: number
}

export type Isolation = "standard" | "strong" | "vm"

export interface Place {
  id: string
  name: string
  kind: string
  default: boolean
  available: boolean
  reason?: string
  capabilities: {
    isolated: boolean
    runs_in: RunsIn | null
    network_modes: string[]
    isolation: Isolation[]
  }
}

/** A window its person shares, by the app Agentry Link on their computer. */
export interface SharedWindow {
  id: string
  title: string
  app: string
  minimized: boolean
  /** This is a dialog of that window. */
  parent?: string
}
export interface Computer {
  id: string
  name: string
  connected: boolean
  windows: SharedWindow[]
  /** May be controlled by hand from here. Not there for an old app. */
  control?: boolean
}

export interface NewSandbox {
  name: string
  place?: string
  workspace_path?: string
  template?: {
    image?: string
    network?: "open" | "off"
    isolation?: Isolation
    env?: Record<string, string>
  }
}

export const DESKTOP_IMAGE = "ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1"
export const isDesktop = (s: Sandbox) => s.image.includes("sandbox-desktop")

export const SIGNED_OUT = "signed-out"

export class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function call<T>(
  method: string,
  path: string,
  body?: unknown
): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/v1${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
          }),
    })
  } catch {
    throw new ApiError(0, "The sandbox service does not answer.")
  }
  if (res.status === 204) return undefined as T
  const data = await res.json().catch(() => undefined)
  // The key was revoked, or the session is over: the page asks who it is again.
  if (res.status === 401 && path !== "/session")
    window.dispatchEvent(new Event(SIGNED_OUT))
  if (!res.ok)
    throw new ApiError(
      res.status,
      data?.error?.message ?? `The service answered ${res.status}.`
    )
  return data as T
}

const at = (id: string) => `/sandboxes/${encodeURIComponent(id)}`

export const api = {
  session: () => call<Session>("GET", "/session"),
  signIn: (key: string) => call<Session>("POST", "/session", { key }),
  signOut: () => call<void>("DELETE", "/session"),
  places: async () => (await call<{ data: Place[] }>("GET", "/backends")).data,
  list: async () => (await call<{ data: Sandbox[] }>("GET", "/sandboxes")).data,
  get: (id: string) => call<Sandbox>("GET", at(id)),
  create: (body: NewSandbox) => call<Sandbox>("POST", "/sandboxes", body),
  start: (id: string) => call<Sandbox>("POST", `${at(id)}/start`),
  stop: (id: string) => call<Sandbox>("POST", `${at(id)}/stop`),
  keepRunning: (id: string, on: boolean) =>
    call<Sandbox>("PUT", `${at(id)}/keep-running`, { on }),
  check: (id: string) => call<Sandbox>("POST", `${at(id)}/check`),
  remove: (id: string) => call<void>("DELETE", at(id)),
  sites: (id: string) =>
    call<NetworkLog>("GET", `${at(id)}/network-log?group=host&limit=500`),
  snapshots: async () =>
    (await call<{ data: Snapshot[] }>("GET", "/snapshots")).data,
  saveSnapshot: (id: string) =>
    call<Snapshot>("POST", `${at(id)}/snapshots`, {}),
  restore: (id: string, snapshot: string) =>
    call<Sandbox>("POST", `${at(id)}/restore`, { snapshot }),
  removeSnapshot: (id: string) =>
    call("DELETE", `/snapshots/${encodeURIComponent(id)}`),
  usage: () => call<Usage>("GET", "/limits"),
  activity: async (limit: number) =>
    (await call<{ data: ActivityEntry[] }>("GET", `/activity?limit=${limit}`))
      .data,
  computers: async () =>
    (await call<{ data: Computer[] }>("GET", "/computers")).data,
  computerCode: () =>
    call<{ code: string; expires_at: number }>("POST", "/computers/codes"),
  stopComputer: (id: string) => call<void>("POST", `/computers/${id}/stop`),
  removeComputer: (id: string) => call<void>("DELETE", `/computers/${id}`),
  control: (id: string, action: "take" | "release") =>
    call<{ holder: "person" | null }>("POST", `${at(id)}/ports/6081/control`, {
      action,
    }),
  holder: (id: string) =>
    call<{ holder: "person" | null }>("GET", `${at(id)}/ports/6081/control`),
}

const socketBase = () =>
  `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1`
export const screenSocket = (id: string) =>
  `${socketBase()}${at(id)}/ports/6080/`
export const windowSocket = (computer: string, window: string) =>
  `${socketBase()}/computers/${computer}/windows/${window}/live`
export const controlSocket = (computer: string, window: string) =>
  `${socketBase()}/computers/${computer}/windows/${window}/control`
/** The screen now. Looking neither wakes a desktop nor keeps it awake. */
export const pictureUrl = (id: string) => `/v1${at(id)}/screen?at=${Date.now()}`
export const snapshotUrl = (id: string) =>
  `/v1/snapshots/${encodeURIComponent(id)}/download`
export const fileUrl = (id: string, path: string) =>
  `/v1${at(id)}/envd/files?${new URLSearchParams({ path })}`

/** The programs and files inside a sandbox, as the user `agent`. */
export function inside(id: string) {
  const asAgent: Interceptor = (next) => (req) => {
    req.header.set("X-Envd-User", "agent")
    return next(req)
  }
  const transport = createConnectTransport({
    baseUrl: `${location.origin}/v1${at(id)}/envd`,
    interceptors: [asAgent],
  })
  return {
    process: createClient(Process, transport),
    files: createClient(Filesystem, transport),
    async upload(path: string, file: File) {
      const form = new FormData()
      form.append("file", file)
      const res = await fetch(fileUrl(id, path), {
        method: "POST",
        body: form,
        headers: { "X-Envd-User": "agent" },
      })
      if (!res.ok) throw new Error(`${file.name} could not be uploaded.`)
    },
  }
}

/** A problem in words for the person. */
export const said = (e: unknown) =>
  e && typeof e === "object" && "rawMessage" in e
    ? String(e.rawMessage)
    : e instanceof Error
      ? e.message
      : String(e)
