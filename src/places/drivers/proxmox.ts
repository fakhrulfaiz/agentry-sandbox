/**
 * Proxmox VE: each sandbox is a virtual machine of its own, cloned from a template that an admin made (Linux on amd64
 * with cloud-init, the QEMU guest agent and iptables).
 *
 * - The driver makes an SSH key for each machine, gives it to cloud-init, and reads the machine's host key through the
 *   guest agent, so the first connection is already to the right machine. envd is reached through that SSH connection.
 * - Proxmox's own firewall keeps others out and, for `open`, private addresses unreachable. It must be on for the
 *   datacenter; without it no sandbox is made.
 *
 * Config `{ url: 'https://host:8006', node, template, storage?, pool?, host_key }`, secrets `{ token }`
 * (`user@realm!name=uuid`). `host_key` is the SHA-256 of the server's certificate, which is usually self-signed.
 */
import type { Duplex } from 'node:stream'
import ssh2, { type Client as SshClient } from 'ssh2'
import { loadEnvdBinary } from '../../backends/envd-binary.ts'
import { networkModeOf } from '../../backends/network-mode.ts'
import type { SandboxConfig } from '../../config.ts'
import { sq } from '../../envd/run.ts'
import { BLOCKED_RANGES } from '../../../images/network/policy.ts'
import type { TemplateSpec } from '../../store/types.ts'
import { HostKeyChangedError, TransientPlaceError, type Driver, type Handle } from '../driver.ts'
import { ENVD_PORT, envdAnswers, startEnvd } from '../envd-setup.ts'
import { createEnsureImage } from '../images.ts'
import type { DriverFactory } from '../registry.ts'
import { jsonOf, scrub, send, type Target } from '../rest.ts'
import { fingerprint, sshConnectOptions } from '../ssh.ts'
import { createReaches, listenFor } from '../tunnel.ts'
import { dockerClient } from './docker.ts'

const TAG = 'agentry-sandbox'
const LOGIN = 'agentry'
const KEY = 'secret.sshKey'
const TASK_TIMEOUT_MS = 10 * 60_000
const BOOT_TIMEOUT_MS = 5 * 60_000
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export interface ProxmoxPlace {
  url: string
  node: string
  template: number
  storage?: string
  pool?: string
  token: string
  /** Null: the admin's test, which only learns the certificate. */
  hostKey: string | null
}

interface Vm { vmid: number; name?: string; status?: string; tags?: string; template?: number; node?: string }

export interface ProxmoxDeps {
  envdBinary?: () => Promise<Buffer>
  pollMs?: number
  sshPort?: number
}

/** ssh2 now and then makes a key that it cannot read itself. */
function newKey(): { private: string; public: string } {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519')
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error) && !(ssh2.utils.parseKey(pair.public) instanceof Error)) return pair
  }
}

export function createProxmoxDriver(config: SandboxConfig, place: ProxmoxPlace, deps: ProxmoxDeps = {}): Driver {
  const pollMs = deps.pollMs ?? 1_000
  let observed: string | undefined
  const target: Target = { name: 'Proxmox', url: place.url, pinned: place.hostKey, seen: (fp) => { observed = fp }, secrets: [place.token] }
  const envdBinary = deps.envdBinary ?? (() => {
    const docker = dockerClient(config, undefined)
    return loadEnvdBinary(docker, config.envdImage, createEnsureImage(docker), 'linux/amd64')
  })

  async function ask<T>(method: string, path: string, what: string, form?: Record<string, string>, timeoutMs?: number): Promise<T> {
    const a = await send(target, method, `/api2/json${path}`, {
      headers: { authorization: `PVEAPIToken=${place.token}`, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    })
    if (a.status < 300) return jsonOf(a).data as T
    if (a.status === 401) throw new Error('Proxmox refused the API token')
    if (a.status === 502 || a.status === 503 || a.status === 504 || a.status === 595) throw new TransientPlaceError(`Proxmox is busy (HTTP ${String(a.status)}) while ${what}`)
    const { message, errors } = jsonOf(a) as { message?: string; errors?: Record<string, string> }
    const why = [message?.trim(), ...Object.entries(errors ?? {}).map(([k, v]) => `${k}: ${v.trim()}`)].filter(Boolean).join('; ')
    throw new Error(scrub(target, `Proxmox: ${what} failed (HTTP ${String(a.status)})${why ? `: ${why.slice(0, 300)}` : ''}`))
  }
  const node = `/nodes/${place.node}`
  const vm = (id: string | number) => `${node}/qemu/${String(id)}`

  /** Most changes are tasks that go on after the answer. */
  async function done(task: Promise<string>, what: string): Promise<void> {
    const id = await task
    if (typeof id !== 'string' || !id.startsWith('UPID:')) return
    const until = Date.now() + TASK_TIMEOUT_MS
    for (;;) {
      const s = await ask<{ status: string; exitstatus?: string }>('GET', `${node}/tasks/${encodeURIComponent(id)}/status`, what)
      if (s.status === 'stopped') {
        if (s.exitstatus === 'OK' || s.exitstatus?.startsWith('WARNINGS')) return
        throw new Error(scrub(target, `Proxmox: ${what} failed: ${(s.exitstatus ?? 'no reason given').slice(0, 300)}`))
      }
      if (Date.now() > until) throw new Error(`Proxmox: ${what} took more than 10 minutes`)
      await sleep(pollMs)
    }
  }

  const vmOf = (handle: Handle): string => {
    if (!handle.vmid || !/^\d{3,9}$/u.test(handle.vmid)) throw new Error('this sandbox has no virtual machine recorded')
    return handle.vmid
  }
  const nameOf = (id: string) => `agentry-${id.replace(/[^A-Za-z0-9-]/gu, '-')}`
  /** Only machines that this driver made: they carry its tag and the sandbox's name. */
  const ours = async (): Promise<Vm[]> => (await ask<Vm[]>('GET', `${node}/qemu`, 'listing machines')).filter((v) => !v.template && (v.tags ?? '').split(/[;, ]/u).includes(TAG))
  async function mine(id: string, vmid: string): Promise<Vm | undefined> {
    const v = (await ours()).find((o) => String(o.vmid) === vmid)
    return v && (v.name === undefined || v.name === nameOf(id)) ? v : undefined
  }

  async function firewall(vmid: string, spec: TemplateSpec): Promise<void> {
    const off = networkModeOf(spec) === 'off'
    for (let n = (await ask<unknown[]>('GET', `${vm(vmid)}/firewall/rules`, 'reading the firewall')).length; n > 0; n--) await ask('DELETE', `${vm(vmid)}/firewall/rules/0`, 'clearing the firewall')
    // Each new rule goes on top, so the last one here is looked at first.
    const rules: Record<string, string>[] = [
      ...(off ? [] : [...BLOCKED_RANGES, 'fc00::/7'].map((dest) => ({ type: 'out', action: 'DROP', dest }))),
      ...(off ? [] : ['udp', 'tcp'].map((proto) => ({ type: 'out', action: 'ACCEPT', proto, dport: '53' }))),
      { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '22' },
    ]
    for (const rule of rules) await ask('POST', `${vm(vmid)}/firewall/rules`, 'setting the firewall', { enable: '1', ...rule })
    await ask('PUT', `${vm(vmid)}/firewall/options`, 'setting the firewall', { enable: '1', dhcp: '1', ndp: '1', policy_in: 'DROP', policy_out: off ? 'DROP' : 'ACCEPT' })
  }

  /** The machine's address and host key, told by its guest agent. */
  async function find(vmid: string): Promise<{ host: string; hostKey: string }> {
    const until = Date.now() + BOOT_TIMEOUT_MS
    let last = 'its guest agent does not answer; the template needs qemu-guest-agent'
    for (;;) {
      try {
        const nets = await ask<{ result?: { name: string; 'ip-addresses'?: { 'ip-address': string; 'ip-address-type': string }[] }[] }>('GET', `${vm(vmid)}/agent/network-get-interfaces`, 'asking for the address')
        const host = nets.result?.filter((n) => n.name !== 'lo').flatMap((n) => n['ip-addresses'] ?? []).find((a) => a['ip-address-type'] === 'ipv4' && !a['ip-address'].startsWith('169.254.'))?.['ip-address']
        last = 'it has no address yet'
        if (host) {
          last = 'its SSH server is not ready'
          const file = await ask<{ content?: string }>('GET', `${vm(vmid)}/agent/file-read?file=${encodeURIComponent('/etc/ssh/ssh_host_ed25519_key.pub')}`, 'reading the host key')
          const blob = /^ssh-ed25519 ([A-Za-z0-9+/=]+)/u.exec(file.content ?? '')?.[1]
          if (blob) return { host, hostKey: fingerprint(Buffer.from(blob, 'base64')) }
        }
      } catch (e) {
        if (e instanceof Error && /refused the API token|HTTP 403/u.test(e.message)) throw e
      }
      if (Date.now() > until) throw new Error(`the virtual machine did not get ready within 5 minutes: ${last}`)
      await sleep(pollMs)
    }
  }

  // One SSH connection for each machine.
  const clients = new Map<string, Promise<SshClient>>()
  function ssh(handle: Handle): Promise<SshClient> {
    const vmid = vmOf(handle)
    const have = clients.get(vmid)
    if (have) return have
    const forget = () => { if (clients.get(vmid) === made) clients.delete(vmid) }
    const made = new Promise<SshClient>((resolve, reject) => {
      const { host, hostKey } = handle
      const privateKey = handle[KEY]
      if (!host || !hostKey || !privateKey) return reject(new Error('this sandbox has no SSH sign-in recorded'))
      const c = new ssh2.Client()
      c.once('ready', () => resolve(c))
      c.on('error', (e) => { forget(); reject(e) })
      c.on('close', () => { forget(); reject(new Error('the SSH connection closed')) })
      c.connect({ host, port: deps.sshPort ?? 22, username: LOGIN, ...sshConnectOptions({ privateKey, pinned: hostKey }) })
    })
    clients.set(vmid, made)
    made.catch(() => {})
    return made
  }
  function drop(vmid: string): void {
    tunnels.drop(vmid)
    void clients.get(vmid)?.then((c) => c.end(), () => {})
    clients.delete(vmid)
  }
  const known = new Map<string, Handle>()
  const tunnels = createReaches((vmid) => listenFor(() => connect(known.get(vmid)!, ENVD_PORT)))
  const reach = (handle: Handle) => {
    known.set(vmOf(handle), handle)
    return tunnels.of(vmOf(handle))
  }

  async function connect(handle: Handle, port: number): Promise<Duplex> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('invalid port')
    const c = await ssh(handle)
    return new Promise((resolve, reject) => c.forwardOut('127.0.0.1', 0, '127.0.0.1', port, (e, channel) => (e ? reject(new Error(`nothing answers on port ${String(port)} in the sandbox`)) : resolve(channel))))
  }

  async function shell(handle: Handle, script: string, input?: Buffer): Promise<{ code: number; text: string }> {
    const c = await ssh(handle)
    return new Promise((resolve, reject) => {
      c.exec(`sudo -n sh -c ${sq(script)}`, (e, stream) => {
        if (e) return reject(e)
        let text = ''
        const limit = setTimeout(() => { stream.destroy(); reject(new Error('no answer within 3 minutes')) }, 180_000)
        stream.on('data', (d: Buffer) => { text += d.toString() })
        stream.stderr.on('data', (d: Buffer) => { text += d.toString() })
        stream.on('close', (code: number | null) => { clearTimeout(limit); resolve({ code: code ?? 255, text }) })
        stream.end(input)
      })
    })
  }

  async function launch(handle: Handle): Promise<Handle> {
    const vmid = vmOf(handle)
    drop(vmid)
    const next = { ...handle, ...(await find(vmid)) }
    // cloud-init puts the key in place a little after the SSH server starts.
    const until = Date.now() + 90_000
    for (;;) {
      try {
        await ssh(next)
        break
      } catch (e) {
        if (Date.now() > until) throw new Error(`the virtual machine did not let the service in over SSH (${(e as Error).message}); the template needs cloud-init`)
        await sleep(pollMs)
      }
    }
    await startEnvd((script, input) => shell(next, script, input), envdBinary, { guard: true })
    await envdAnswers((await reach(next)).baseUrl, config.startTimeoutMs)
    return next
  }

  async function erase(vmid: string): Promise<void> {
    drop(vmid)
    known.delete(vmid)
    const { status } = await ask<{ status?: string }>('GET', `${vm(vmid)}/status/current`, 'reading the machine')
    if (status === 'running') await done(ask('POST', `${vm(vmid)}/status/stop`, 'stopping the machine', {}), 'stopping the machine')
    await done(ask('DELETE', `${vm(vmid)}?purge=1&destroy-unreferenced-disks=1`, 'deleting the machine'), 'deleting the machine')
  }

  return {
    kind: 'proxmox',
    capabilities: { persistent: true, reset: true, keepFilesOnReset: false, isolated: true, runsIn: 'vm', network: true, networkModes: ['open', 'off'], isolation: ['standard'], resources: true, gpu: false, envdBuiltIn: false, runsAsRoot: true, templateFields: ['packages', 'setupCommands', 'env', 'network', 'files', 'resources'] },
    fieldHints: { image: 'a Proxmox sandbox starts from the virtual machine template of its place' },
    observedHostKey: () => observed,

    async probe() {
      if (place.hostKey === null) {
        // Only the certificate is looked at; the token is not sent before somebody confirmed it.
        await send(target, 'GET', '/').catch(() => {})
        return observed ? { ok: true, version: 'Proxmox VE' } : { ok: false, reason: 'Proxmox could not be reached at this address' }
      }
      try {
        const { version } = await ask<{ version?: string }>('GET', '/version', 'reading the version')
        const template = (await ask<Vm[]>('GET', `${node}/qemu`, 'listing machines')).find((v) => v.vmid === place.template)
        if (!template?.template) return { ok: false, reason: `there is no template ${String(place.template)} on ${place.node} that this token may see` }
        const guard = await ask<{ enable?: number }>('GET', '/cluster/firewall/options', 'reading the firewall')
        if (!guard.enable) return { ok: false, reason: 'the firewall of Proxmox is off; turn it on under Datacenter, Firewall, Options (first allow your own access)' }
        return { ok: true, version: `Proxmox VE ${version ?? ''}`.trim() }
      } catch (e) {
        return { ok: false, reason: (e as Error).message, ...(e instanceof HostKeyChangedError ? { hostKeyChanged: true as const } : {}) }
      }
    },

    async create(id, _owner, spec, ctx) {
      const key = newKey()
      let vmid = ''
      ctx.progress?.({ stage: 'starting' })
      // Somebody else may take the number between the two calls.
      for (let tries = 0; !vmid; tries++) {
        const next = String(await ask<string>('GET', '/cluster/nextid', 'choosing a number'))
        try {
          await done(ask('POST', `${vm(place.template)}/clone`, 'cloning the template', { newid: next, name: nameOf(id), ...(place.pool ? { pool: place.pool } : {}), ...(place.storage ? { storage: place.storage, full: '1' } : {}) }), 'cloning the template')
          vmid = next
        } catch (e) {
          if (tries >= 4 || !/already exists|config file/iu.test((e as Error).message)) throw e
        }
      }
      try {
        const { net0 } = await ask<{ net0?: string }>('GET', `${vm(vmid)}/config`, 'reading the machine')
        if (!net0) throw new Error('the template has no network device (net0)')
        const { cpus, memoryMb } = spec.resources ?? {}
        await ask('PUT', `${vm(vmid)}/config`, 'setting up the machine', {
          tags: TAG, ciuser: LOGIN, ipconfig0: 'ip=dhcp', agent: '1', onboot: '0',
          // Proxmox wants this one encoded twice.
          sshkeys: encodeURIComponent(key.public.trim()),
          net0: `${net0.split(',').filter((p) => !p.startsWith('firewall=')).join(',')},firewall=1`,
          ...(cpus !== undefined ? { cores: String(Math.ceil(cpus)) } : {}), ...(memoryMb !== undefined ? { memory: String(Math.ceil(memoryMb)) } : {}),
        })
        await firewall(vmid, spec)
        await done(ask('POST', `${vm(vmid)}/status/start`, 'starting the machine', {}), 'starting the machine')
        return await launch({ vmid, [KEY]: key.private })
      } catch (e) {
        await erase(vmid).catch(() => {})
        throw e
      }
    },

    async start(id, handle) {
      const vmid = vmOf(handle)
      const v = await mine(id, vmid)
      if (!v) throw new Error('the virtual machine no longer exists')
      if (v.status !== 'running') await done(ask('POST', `${vm(vmid)}/status/start`, 'starting the machine', {}), 'starting the machine')
      return launch(handle)
    },

    async stop(handle) {
      const vmid = vmOf(handle)
      drop(vmid)
      const v = (await ours()).find((o) => String(o.vmid) === vmid)
      if (v?.status === 'running') await done(ask('POST', `${vm(vmid)}/status/shutdown`, 'stopping the machine', { forceStop: '1', timeout: '30' }), 'stopping the machine')
    },

    async destroy(id, handle) {
      const v = handle.vmid ? await mine(id, vmOf(handle)) : (await ours()).find((o) => o.name === nameOf(id))
      if (v) await erase(String(v.vmid))
    },

    async status(handle) {
      if (!handle.vmid) return 'missing'
      const v = (await ours()).find((o) => String(o.vmid) === vmOf(handle))
      return !v ? 'missing' : v.status === 'running' ? 'running' : 'stopped'
    },

    envdEndpoint: async (handle) => ({ baseUrl: (await reach(handle)).baseUrl }),
    portConnect: connect,
    // The name is all that the machine tells: ids are `sbx_...`, and a name may not have a `_`.
    listManaged: async () => (await ours()).flatMap((v) => (v.name?.startsWith('agentry-sbx-') ? [{ id: `sbx_${v.name.slice('agentry-sbx-'.length)}`, owner: '', handle: { vmid: String(v.vmid) } }] : [])),

    async maintain(_id, handle, spec) {
      const { policy_out } = await ask<{ policy_out?: string }>('GET', `${vm(vmOf(handle))}/firewall/options`, 'reading the firewall')
      if ((policy_out === 'DROP') !== (networkModeOf(spec) === 'off')) await firewall(vmOf(handle), spec)
    },

    async close() {
      tunnels.closeAll()
      for (const vmid of [...clients.keys()]) drop(vmid)
    },
  }
}

export function proxmoxFactory(config: SandboxConfig, deps: ProxmoxDeps = {}): DriverFactory {
  return ({ config: c }, secrets, opts) => {
    const name = (key: string): string | undefined => {
      const v = c[key]
      if (v === undefined || v === '') return undefined
      if (typeof v !== 'string' || !/^[A-Za-z0-9][\w.-]{0,63}$/u.test(v)) throw new Error(`${key} is not a valid name`)
      return v
    }
    let url: URL
    try {
      url = new URL(String(c.url))
    } catch {
      throw new Error('the address must look like https://proxmox.example.com:8006')
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search) throw new Error('the address must look like https://proxmox.example.com:8006')
    const [node, storage, pool, template] = [name('node'), name('storage'), name('pool'), Number(c.template)]
    if (!node) throw new Error('node is required')
    if (!Number.isInteger(template) || template < 100) throw new Error('template must be the number of a virtual machine template')
    if (!/^[^\s@!=]+@[\w-]+![\w.-]+=[0-9a-f-]{36}$/iu.test(secrets.token ?? '')) throw new Error('the API token must look like user@pam!name=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx')
    if (typeof c.host_key !== 'string' && !opts?.forTest) throw new Error('host_key is required: test the connection and confirm the certificate first')
    return createProxmoxDriver(config, { url: url.origin, node, template, token: secrets.token!, hostKey: typeof c.host_key === 'string' ? c.host_key : null, ...(storage ? { storage } : {}), ...(pool ? { pool } : {}) }, deps)
  }
}
