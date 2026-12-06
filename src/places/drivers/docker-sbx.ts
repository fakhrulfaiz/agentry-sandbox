/**
 * Docker Sandboxes (`docker sandbox` / `sbx`) as a place: each sandbox is a
 * Docker sbx microVM (its own Docker daemon, hypervisor isolation). We keep
 * agentry's envd control plane by installing/starting envd inside the microVM
 * (the ssh-machine pattern), so exec/files/PTY/DSH/bootstrap stay unchanged.
 *
 * Local-first. Auth: host pre-login, or a Docker PAT stored as a sealed place
 * secret and used with `docker sandbox login --username <id> --password-stdin`.
 * Never log the PAT.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { Duplex } from 'node:stream'
import type { SandboxConfig } from '../../config.ts'
import type { GpuInfo, TemplateSpec } from '../../store/types.ts'
import type { Availability, Capabilities, Driver, Handle, ImageInfo, StartContext } from '../driver.ts'
import type { DriverFactory } from '../registry.ts'

export interface RunResult { code: number; stdout: string; stderr: string }
export type Runner = (cmd: string, args: string[], opts?: { stdin?: string; timeoutMs?: number }) => Promise<RunResult>

export function systemRunner(): Runner {
  return (cmd, args, opts) => new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    if (opts?.stdin !== undefined) child.stdin.end(opts.stdin)
    else child.stdin.end()
    let done = false
    const finish = (code: number) => { if (done) return; done = true; resolve({ code, stdout, stderr }) }
    child.on('error', (e) => finish(127 + (e.message ? 0 : 0)))
    child.on('close', (code) => finish(code ?? 1))
    if (opts?.timeoutMs) setTimeout(() => { try { child.kill('SIGKILL') } catch {} ; finish(124) }, opts.timeoutMs).unref()
  })
}

const text = (r: RunResult) => `${r.stdout}\n${r.stderr}`.trim()

/** True when the CLI output means "not logged in / auth required". */
export function looksUnauthed(out: string): boolean {
  return /log\s*in|login required|not logged in|unauthori[sz]ed|authentication required|denied/i.test(out)
}

export function parseVersion(out: string): string | undefined {
  const m = out.match(/\b(\d+\.\d+\.\d+(?:[.-][\w]+)?)\b/)
  return m?.[1]
}

export interface DockerSbxConfig {
  /** Local microVMs (default). Cloud is reserved for a follow-up. */
  mode: 'local'
  /** Optional docker username for PAT login. */
  dockerUsername?: string
  /** Optional sbx template/image reference. */
  template?: string
}

export interface DockerSbxDeps {
  run?: Runner
}

const NAME = /^agentry-sbx-[A-Za-z0-9_-]{1,64}$/u

export function sandboxName(id: string): string {
  return `agentry-sbx-${id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || randomBytes(4).toString('hex')}`
}

export function createDockerSbxDriver(_config: SandboxConfig, place: DockerSbxConfig & { dockerPat?: string }, deps: DockerSbxDeps = {}): Driver {
  const run = deps.run ?? systemRunner()
  const capabilities: Capabilities = {
    persistent: true,
    reset: true,
    keepFilesOnReset: true,
    isolated: true, // microVM
    network: true,
    networkModes: ['open', 'off'], // 'sites' only once sbx per-sandbox allowlist parity is proven
    isolation: ['standard'],
    resources: false,
    gpu: false,
    envdBuiltIn: false,
    runsAsRoot: true,
    templateFields: ['image', 'workspacePath'],
    snapshots: [], // workspace snapshot is provided generically by the service via envd
  }

  async function dockerSandbox(args: string[], opts?: { stdin?: string; timeoutMs?: number }): Promise<RunResult> {
    // Prefer `docker sandbox` subcommand; callers treat non-zero as failure.
    return run('docker', ['sandbox', ...args], opts)
  }

  async function ensureLogin(): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!place.dockerPat) return { ok: true }
    const username = place.dockerUsername
    if (!username) return { ok: false, reason: 'docker_username is required when docker_pat is set' }
    const r = await dockerSandbox(['login', '--username', username, '--password-stdin'], { stdin: `${place.dockerPat}\n`, timeoutMs: 30_000 })
    if (r.code === 0) return { ok: true }
    const out = text(r)
    return { ok: false, reason: `Docker sandbox login failed: ${out || `exit ${r.code}`}` }
  }

  const driver: Driver = {
    kind: 'docker-sbx',
    capabilities,
    async probe(): Promise<Availability & { gpus?: GpuInfo[] }> {
      // 1) CLI present?
      const ver = await dockerSandbox(['version'], { timeoutMs: 10_000 })
      if (ver.code !== 0) {
        const out = text(ver)
        if (/unknown command|is not a docker command|not found|No such file/i.test(out)) {
          return { ok: false, reason: 'docker sandbox (sbx) is not installed on this host' }
        }
        return { ok: false, reason: `docker sandbox is not available: ${out || `exit ${ver.code}`}` }
      }
      // 2) login if PAT configured
      const login = await ensureLogin()
      if (!login.ok) return { ok: false, reason: login.reason }
      // 3) authenticated / reachable?
      const ls = await dockerSandbox(['ls'], { timeoutMs: 15_000 })
      if (ls.code !== 0) {
        const out = text(ls)
        if (looksUnauthed(out)) return { ok: false, reason: 'docker sandbox is not logged in (set a Docker PAT secret or run `docker sandbox login` on the host)' }
        return { ok: false, reason: `docker sandbox is not ready: ${out || `exit ${ls.code}`}` }
      }
      return { ok: true, version: parseVersion(text(ver)) ?? 'unknown' }
    },
    async describeImage(_image: string): Promise<ImageInfo | undefined> {
      return undefined
    },
    async create(id: string, owner: string, spec: TemplateSpec, _ctx: StartContext): Promise<Handle> {
      const name = sandboxName(id)
      const args = ['create', '--name', name]
      // mountless by default (no workspace mount). template/image if provided.
      const tmpl = place.template ?? spec.image
      if (tmpl) args.push(tmpl)
      const r = await dockerSandbox(args, { timeoutMs: 120_000 })
      if (r.code !== 0) throw new Error(`docker sandbox create failed: ${text(r) || `exit ${r.code}`}`)
      // TODO(B1): install/start envd inside the microVM and record its endpoint.
      // For now we record the sandbox identity; envdEndpoint will fail clearly until wired.
      return { sandbox: name, id, owner, workspace: spec.workspacePath ?? '/workspace' }
    },
    async start(_id: string, handle: Handle, _spec: TemplateSpec, _ctx: StartContext): Promise<Handle> {
      const name = handle.sandbox
      if (!name) throw new Error('missing sbx handle')
      const r = await dockerSandbox(['start', name], { timeoutMs: 60_000 })
      if (r.code !== 0) throw new Error(`docker sandbox start failed: ${text(r) || `exit ${r.code}`}`)
      return handle
    },
    async stop(handle: Handle): Promise<void> {
      const name = handle.sandbox
      if (!name) return
      const r = await dockerSandbox(['stop', name], { timeoutMs: 60_000 })
      if (r.code !== 0) throw new Error(`docker sandbox stop failed: ${text(r) || `exit ${r.code}`}`)
    },
    async destroy(_id: string, handle: Handle): Promise<void> {
      const name = handle.sandbox
      if (!name) return
      const r = await dockerSandbox(['rm', '-f', name], { timeoutMs: 60_000 })
      if (r.code !== 0) {
        const out = text(r)
        if (/not found|no such|does not exist/i.test(out)) return
        throw new Error(`docker sandbox rm failed: ${out || `exit ${r.code}`}`)
      }
    },
    async status(handle: Handle): Promise<'running' | 'stopped' | 'missing'> {
      const name = handle.sandbox
      if (!name) return 'missing'
      const r = await dockerSandbox(['ls', '--format', '{{.Name}}\t{{.Status}}'], { timeoutMs: 15_000 })
      if (r.code !== 0) return 'missing'
      const line = r.stdout.split('\n').map((l) => l.trim()).find((l) => l.startsWith(`${name}\t`) || l === name)
      if (!line) return 'missing'
      const status = line.split('\t')[1]?.toLowerCase() ?? ''
      if (/run|up/.test(status)) return 'running'
      if (/stop|exit|created/.test(status)) return 'stopped'
      return 'running'
    },
    async envdEndpoint(handle: Handle): Promise<{ baseUrl: string; token?: string; headers?: Record<string, string>; release?: () => void }> {
      // TODO(B1): bridge to envd inside the sbx microVM (local tunnel over `docker sandbox exec`).
      const name = handle.sandbox ?? 'unknown'
      throw new Error(`docker-sbx envd endpoint is not wired yet for ${name} (sbx microVM created; envd tunnel pending)`)
    },
    async portConnect(_handle: Handle, _port: number): Promise<Duplex> {
      throw new Error('docker-sbx port preview is not implemented yet')
    },
    async listManaged(): Promise<{ id: string; owner: string; handle: Handle }[]> {
      const r = await dockerSandbox(['ls', '--format', '{{.Name}}'], { timeoutMs: 15_000 })
      if (r.code !== 0) return []
      return r.stdout.split('\n').map((l) => l.trim()).filter((n) => NAME.test(n)).map((name) => ({
        id: name.replace(/^agentry-sbx-/, ''),
        owner: '',
        handle: { sandbox: name },
      }))
    },
  }

  return driver
}

/** Registry factory for kind `docker-sbx`. */
export function dockerSbxFactory(config: SandboxConfig): DriverFactory {
  return (record, secrets) => {
    const mode = record.config.mode === undefined || record.config.mode === 'local' ? 'local' : null
    if (mode !== 'local') throw new Error("mode must be 'local'")
    const dockerUsername = typeof record.config.docker_username === 'string' ? record.config.docker_username : undefined
    const template = typeof record.config.template === 'string' ? record.config.template : undefined
    const dockerPat = typeof secrets.docker_pat === 'string' && secrets.docker_pat ? secrets.docker_pat : undefined
    return createDockerSbxDriver(config, { mode, ...(dockerUsername ? { dockerUsername } : {}), ...(template ? { template } : {}), ...(dockerPat ? { dockerPat } : {}) })
  }
}
