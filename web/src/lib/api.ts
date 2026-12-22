// Everything the page asks of the service. The cookie of the session goes along by itself.
import { createClient, type Interceptor } from "@connectrpc/connect"
import { createConnectTransport } from "@connectrpc/connect-web"

import { Filesystem } from "../../../src/envd/gen/filesystem/filesystem_pb"
import { Process } from "../../../src/envd/gen/process/process_pb"

export type State =
  "provisioning" | "running" | "stopped" | "failed" | "deleting"

export interface Sandbox {
  id: string
  name: string
  place: string
  state: State
  image: string
  workspace_path: string
  error: string | null
  progress?: { stage: string; step?: number; steps?: number; detail?: string }
}

export interface Place {
  id: string
  name: string
  kind: string
  default: boolean
  available: boolean
  reason?: string
  capabilities: { isolated: boolean; network_modes: string[] }
}

export interface NewSandbox {
  name: string
  place?: string
  workspace_path?: string
  template?: {
    image?: string
    network?: "open" | "off"
    env?: Record<string, string>
  }
}

export const DESKTOP_IMAGE = "ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1"
export const isDesktop = (s: Sandbox) => s.image.includes("sandbox-desktop")

export class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function call<T>(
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
  if (!res.ok)
    throw new ApiError(
      res.status,
      data?.error?.message ?? `The service answered ${res.status}.`
    )
  return data as T
}

const at = (id: string) => `/sandboxes/${encodeURIComponent(id)}`

export const api = {
  session: () => call<{ owner: string }>("GET", "/session"),
  signIn: (key: string) => call<{ owner: string }>("POST", "/session", { key }),
  signOut: () => call<void>("DELETE", "/session"),
  places: async () => (await call<{ data: Place[] }>("GET", "/backends")).data,
  list: async () => (await call<{ data: Sandbox[] }>("GET", "/sandboxes")).data,
  create: (body: NewSandbox) => call<Sandbox>("POST", "/sandboxes", body),
  start: (id: string) => call<Sandbox>("POST", `${at(id)}/start`),
  stop: (id: string) => call<Sandbox>("POST", `${at(id)}/stop`),
  remove: (id: string) => call<void>("DELETE", at(id)),
  control: (id: string, action: "take" | "release") =>
    call<{ holder: "person" | null }>("POST", `${at(id)}/ports/6081/control`, {
      action,
    }),
  holder: (id: string) =>
    call<{ holder: "person" | null }>("GET", `${at(id)}/ports/6081/control`),
}

export const screenSocket = (id: string) =>
  `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1${at(id)}/ports/6080/`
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
