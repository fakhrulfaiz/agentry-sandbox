/**
 * A Proxmox server for tests: its API over TLS with a certificate of its own, refusing parameters that the real one
 * does not know (taken from its published API description), and one container with an SSH server as each virtual
 * machine. What cloud-init and the guest agent do in a real one is done with `docker exec`.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import type http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const VM_IMAGE = 'agentry-test-vm:1'
const docker = (args: string[], input?: string) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...(input === undefined ? {} : { input }) })

/** `METHOD path` with ids left out, and the parameters each may have. */
const ROUTES: Record<string, string[]> = {
  'GET /version': [],
  'GET /cluster/nextid': [],
  'GET /cluster/firewall/options': [],
  'GET /nodes/N/qemu': ['full'],
  'GET /nodes/N/tasks/T/status': [],
  'POST /nodes/N/qemu/V/clone': ['newid', 'name', 'pool', 'storage', 'full', 'target', 'description', 'format', 'snapname', 'bwlimit'],
  'GET /nodes/N/qemu/V/config': ['current', 'snapshot'],
  'PUT /nodes/N/qemu/V/config': ['tags', 'ciuser', 'ipconfig0', 'agent', 'onboot', 'sshkeys', 'net0', 'cores', 'memory', 'description'],
  'DELETE /nodes/N/qemu/V': ['purge', 'destroy-unreferenced-disks', 'skiplock'],
  'GET /nodes/N/qemu/V/status/current': [],
  'POST /nodes/N/qemu/V/status/start': ['timeout'],
  'POST /nodes/N/qemu/V/status/stop': ['timeout'],
  'POST /nodes/N/qemu/V/status/shutdown': ['timeout', 'forceStop'],
  'GET /nodes/N/qemu/V/firewall/rules': [],
  'POST /nodes/N/qemu/V/firewall/rules': ['type', 'action', 'enable', 'proto', 'dport', 'dest', 'source', 'pos', 'comment'],
  'DELETE /nodes/N/qemu/V/firewall/rules/P': [],
  'GET /nodes/N/qemu/V/firewall/options': [],
  'PUT /nodes/N/qemu/V/firewall/options': ['enable', 'dhcp', 'ndp', 'policy_in', 'policy_out'],
  'GET /nodes/N/qemu/V/agent/network-get-interfaces': [],
  'GET /nodes/N/qemu/V/agent/file-read': ['file', 'count'],
}

interface Machine {
  vmid: number
  name: string
  status: 'running' | 'stopped'
  config: Record<string, string>
  rules: Record<string, string>[]
  options: Record<string, string>
}

export interface FakeProxmox {
  url: string
  token: string
  sshPort: number
  machines: Map<number, Machine>
  /** Every machine that was made, also the deleted ones. */
  made: Machine[]
  calls: string[]
  firewallOn: boolean
  /** A new certificate from the next connection on. */
  changeCertificate(): void
  close(): Promise<void>
}

function certificate(): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), 'pve-'))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'k.pem', '-out', 'c.pem', '-days', '2', '-subj', '/CN=pve'], { cwd: dir, stdio: 'ignore' })
  return { key: readFileSync(join(dir, 'k.pem'), 'utf8'), cert: readFileSync(join(dir, 'c.pem'), 'utf8') }
}

const freePort = () => new Promise<number>((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address() as net.AddressInfo
    s.close(() => resolve(port))
  })
})

export async function startFakeProxmox(): Promise<FakeProxmox> {
  if (spawnSync('docker', ['image', 'inspect', VM_IMAGE]).status !== 0) {
    docker(['build', '-q', '-t', VM_IMAGE, '-'], 'FROM debian:12-slim\nRUN apt-get update && apt-get install -y --no-install-recommends openssh-server sudo iptables perl git ca-certificates && mkdir -p /run/sshd\nCMD ["/usr/sbin/sshd","-D","-e"]\n')
  }
  const token = 'agentry@pve!test=01234567-89ab-cdef-0123-456789abcdef'
  const template: Machine = { vmid: 9000, name: 'template', status: 'stopped', config: { net0: 'virtio=BC:24:11:00:00:01,bridge=vmbr0,firewall=0' }, rules: [], options: {} }
  const state: FakeProxmox = { url: '', token, sshPort: await freePort(), machines: new Map(), made: [], calls: [], firewallOn: true, changeCertificate: () => server.setSecureContext(certificate()), close: async () => {} }
  const box = (id: number) => `agentry-test-vm-${String(state.sshPort)}-${String(id)}`
  const tasks = new Map<string, { looks: number; exit: string }>()
  const task = (exit = 'OK') => {
    const id = `UPID:pve:0000${String(tasks.size)}:00:00:qm:1:agentry@pve!test:`
    tasks.set(id, { looks: 0, exit })
    return id
  }

  function answer(method: string, path: string, params: Record<string, string>): { status?: number; data?: unknown; message?: string; errors?: Record<string, string> } {
    const [, vmid, pos] = [...(/\/qemu\/(\d+)(?:\/firewall\/rules\/(\d+))?/u.exec(path) ?? [])]
    const route = `${method} ${path.replace(/^\/nodes\/pve/u, '/nodes/N').replace(/\/qemu\/\d+/u, '/qemu/V').replace(/\/tasks\/[^/]+/u, '/tasks/T').replace(/\/rules\/\d+$/u, '/rules/P')}`
    state.calls.push(route)
    const allowed = ROUTES[route]
    if (!allowed) return { status: 501, message: `Method '${route}' not implemented` }
    const odd = Object.keys(params).filter((k) => !allowed.includes(k))
    if (odd.length > 0) return { status: 400, message: 'Parameter verification failed.', errors: Object.fromEntries(odd.map((k) => [k, 'property is not defined in schema and the schema does not allow additional properties'])) }
    if (route === 'GET /version') return { data: { version: '9.1.1', release: '9.1' } }
    if (route === 'GET /cluster/nextid') return { data: '100' }
    if (route === 'GET /cluster/firewall/options') return { data: state.firewallOn ? { enable: 1 } : {} }
    if (route === 'GET /nodes/N/qemu') return { data: [{ vmid: 9000, name: 'template', template: 1, status: 'stopped' }, ...[...state.machines.values()].map((m) => ({ vmid: m.vmid, name: m.name, status: m.status, tags: m.config.tags ?? '' }))] }
    if (route === 'GET /nodes/N/tasks/T/status') {
      const t = tasks.get(decodeURIComponent(path.split('/')[4]!))!
      return { data: t.looks++ === 0 ? { status: 'running' } : { status: 'stopped', exitstatus: t.exit } }
    }
    const m = vmid === '9000' ? template : state.machines.get(Number(vmid))
    if (!m) return { status: 500, message: `Configuration file 'nodes/pve/qemu-server/${String(vmid)}.conf' does not exist` }
    switch (route.replace(/^(\w+) \/nodes\/N\/qemu\/V/u, '$1 ')) {
      case 'POST /clone': {
        if (!/^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$/u.test(params.name ?? '')) return { status: 400, message: 'Parameter verification failed.', errors: { name: 'value does not look like a valid DNS name' } }
        const n: Machine = { vmid: Number(params.newid), name: params.name!, status: 'stopped', config: { ...m.config }, rules: [], options: {} }
        state.machines.set(n.vmid, n)
        state.made.push(n)
        return { data: task() }
      }
      case 'GET /config': return { data: m.config }
      case 'PUT /config':
        if (params.sshkeys !== undefined && !/^[-%a-zA-Z0-9_.!~*'()]*$/u.test(params.sshkeys)) return { status: 400, message: 'Parameter verification failed.', errors: { sshkeys: 'invalid format - invalid urlencoded string' } }
        Object.assign(m.config, params)
        return { data: null }
      case 'POST /status/start': {
        if (m.status === 'running') return { status: 500, message: `VM ${String(m.vmid)} already running` }
        if (spawnSync('docker', ['start', box(m.vmid)]).status !== 0) {
          docker(['run', '-d', '--name', box(m.vmid), '--cap-add', 'NET_ADMIN', '-p', `127.0.0.1:${String(state.sshPort)}:22`, VM_IMAGE])
          // cloud-init
          const user = m.config.ciuser!
          docker(['exec', '-i', box(m.vmid), 'sh', '-c', `useradd -m -s /bin/bash ${user} && echo '${user} ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/ci && mkdir -p /home/${user}/.ssh && cat > /home/${user}/.ssh/authorized_keys && chown -R ${user} /home/${user}/.ssh && chmod 700 /home/${user}/.ssh`], decodeURIComponent(m.config.sshkeys!) + '\n')
        }
        m.status = 'running'
        return { data: task() }
      }
      case 'POST /status/stop':
      case 'POST /status/shutdown':
        docker(['stop', '-t', '0', box(m.vmid)])
        m.status = 'stopped'
        return { data: task() }
      case 'GET /status/current': return { data: { vmid: m.vmid, status: m.status } }
      case 'DELETE ':
        if (m.status === 'running') return { data: task(`VM ${String(m.vmid)} is running - destroy failed`) }
        spawnSync('docker', ['rm', '-f', '-v', box(m.vmid)])
        state.machines.delete(m.vmid)
        return { data: task() }
      case 'GET /firewall/rules': return { data: m.rules.map((r, i) => ({ ...r, pos: i })) }
      case 'POST /firewall/rules':
        m.rules.unshift(params)
        return { data: null }
      case 'DELETE /firewall/rules/P':
        m.rules.splice(Number(pos), 1)
        return { data: null }
      case 'GET /firewall/options': return { data: m.options }
      case 'PUT /firewall/options':
        Object.assign(m.options, params)
        return { data: null }
      case 'GET /agent/network-get-interfaces':
        if (m.status !== 'running') return { status: 500, message: `VM ${String(m.vmid)} is not running` }
        return { data: { result: [{ name: 'lo', 'ip-addresses': [{ 'ip-address': '127.0.0.53', 'ip-address-type': 'ipv4' }] }, { name: 'eth0', 'ip-addresses': [{ 'ip-address': 'fe80::1', 'ip-address-type': 'ipv6' }, { 'ip-address': '127.0.0.1', 'ip-address-type': 'ipv4' }] }] } }
      default: return { data: { content: docker(['exec', box(m.vmid), 'cat', params.file!]) } }
    }
  }

  const server = https.createServer(certificate(), (req: http.IncomingMessage, res) => {
    let body = ''
    req.on('data', (d: Buffer) => { body += d.toString() })
    req.on('end', () => {
      const u = new URL(req.url!, 'https://x')
      const say = (status: number, reason: string, value: unknown) => { res.writeHead(status, reason, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (req.headers.authorization !== `PVEAPIToken=${token}`) return say(401, 'authentication failure', { data: null })
      try {
        const a = answer(req.method!, u.pathname.replace(/^\/api2\/json/u, ''), Object.fromEntries([...u.searchParams, ...new URLSearchParams(body)]))
        say(a.status ?? 200, 'x', { data: a.data ?? null, ...(a.message ? { message: `${a.message}\n` } : {}), ...(a.errors ? { errors: a.errors } : {}) })
      } catch (e) {
        say(500, 'x', { data: null, message: String(e) })
      }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  state.url = `https://127.0.0.1:${String((server.address() as net.AddressInfo).port)}`
  state.close = async () => {
    for (const id of state.machines.keys()) spawnSync('docker', ['rm', '-f', '-v', box(id)])
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
  return state
}
