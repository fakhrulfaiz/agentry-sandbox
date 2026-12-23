/**
 * Kubernetes: one pod for each sandbox, with its workspace on a volume claim. The driver talks to the cluster's API
 * only: it puts envd in through `exec` and reaches it through `port-forward`, so nothing is published.
 *
 * - A pod cannot be stopped, so stop deletes it and start makes a new one on the same volume: the workspace stays, what
 *   was installed outside it goes. The shared setup installs the template's packages again.
 * - A pod reserves its CPUs and memory on the cluster.
 * - Two network policies keep everybody out and, for `open`, let sandboxes reach the internet but no private address.
 *   They only work when the cluster's network plugin enforces them.
 *
 * Config `{ namespace?, storage_class?, storage_gb?, runtime_class? }`, secrets `{ kubeconfig }`. Without one the
 * service must itself run in the cluster and uses its own service account.
 */
import { existsSync, readFileSync } from 'node:fs'
import type { Duplex } from 'node:stream'
import { parse } from 'yaml'
import type { SandboxConfig } from '../../config.ts'
import { networkModeOf } from '../../backends/network-mode.ts'
import { loadEnvdBinary } from '../../backends/envd-binary.ts'
import { BLOCKED_RANGES } from '../../../images/network/policy.ts'
import { createEnvdClient } from '../../envd/client.ts'
import type { TemplateSpec } from '../../store/types.ts'
import { TransientPlaceError, type Driver, type Handle, type StartContext } from '../driver.ts'
import { createEnsureImage } from '../images.ts'
import type { DriverFactory } from '../registry.ts'
import { jsonOf, openSocket, scrub, send, type Target } from '../rest.ts'
import { createReaches, listenFor, socketStream } from '../tunnel.ts'
import { CAP_ADD, dockerClient } from './docker.ts'

const ENVD_PORT = 49_983
const LABEL = 'agentry.dev/sandbox'
const NET = 'agentry.dev/network'
const ID = 'agentry.dev/id'
const OWNER = 'agentry.dev/owner'
const START_TIMEOUT_MS = 10 * 60_000
const ACCOUNT = '/var/run/secrets/kubernetes.io/serviceaccount'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export interface Cluster {
  target: Target
  token?: () => string
}

type Obj = Record<string, unknown>
const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

/** The cluster and the sign-in of a kubeconfig's current context. One that would run a program or read files here is refused. */
export function readKubeconfig(source: string): Cluster {
  let doc: { 'current-context'?: string; contexts?: { name: string; context?: Obj }[]; clusters?: { name: string; cluster?: Obj }[]; users?: { name: string; user?: Obj }[] }
  try {
    doc = (parse(source) ?? {}) as typeof doc
  } catch {
    throw new Error('the kubeconfig is not valid YAML')
  }
  const context = doc.contexts?.find((c) => c.name === doc['current-context'])?.context
  const cluster = doc.clusters?.find((c) => c.name === context?.cluster)?.cluster
  const user = doc.users?.find((u) => u.name === context?.user)?.user
  if (!cluster || !user) throw new Error('the kubeconfig has no current context with a cluster and a user')
  if (user.exec || user['auth-provider']) throw new Error('this kubeconfig signs in with a program on your computer, which this service does not run; make a service account with a token for it (see the README)')
  if (cluster['certificate-authority'] || user['client-certificate'] || user['client-key'] || user.tokenFile) throw new Error('this kubeconfig points to files; paste what `kubectl config view --raw --flatten --minify` prints')
  if (cluster['insecure-skip-tls-verify']) throw new Error('this kubeconfig turns off the certificate check; put certificate-authority-data in it instead')
  const url = text(cluster.server)
  if (!url || new URL(url).protocol !== 'https:') throw new Error('the address of the cluster must start with https://')
  const pem = (v: unknown) => (text(v) ? Buffer.from(v as string, 'base64').toString('utf8') : undefined)
  const [ca, cert, key, token] = [pem(cluster['certificate-authority-data']), pem(user['client-certificate-data']), pem(user['client-key-data']), text(user.token)]
  if (!token && !(cert && key)) throw new Error('the kubeconfig has no token and no client certificate')
  return {
    target: { name: 'The cluster', url, ...(ca ? { ca } : {}), ...(cert && key ? { cert, key } : {}), secrets: [token ?? ''] },
    ...(token ? { token: () => token } : {}),
  }
}

/** The cluster that this service itself runs in. */
function ownCluster(): Cluster {
  const { KUBERNETES_SERVICE_HOST: host, KUBERNETES_SERVICE_PORT: port } = process.env
  if (!host || !existsSync(`${ACCOUNT}/token`)) throw new Error('a kubeconfig is required, unless this service itself runs in the cluster')
  // The token is renewed by the cluster, so it is read again each time.
  return { target: { name: 'The cluster', url: `https://${host.includes(':') ? `[${host}]` : host}:${port ?? '443'}`, ca: readFileSync(`${ACCOUNT}/ca.crt`, 'utf8') }, token: () => readFileSync(`${ACCOUNT}/token`, 'utf8').trim() }
}

export interface KubernetesPlace {
  cluster: Cluster
  namespace: string
  storageClass?: string
  storageGb: number
  runtimeClass?: string
}

interface Pod {
  metadata: { name: string; deletionTimestamp?: string; annotations?: Record<string, string> }
  status?: {
    phase?: string
    message?: string
    conditions?: { type: string; status: string; reason?: string; message?: string }[]
    containerStatuses?: { state?: { waiting?: { reason?: string; message?: string }; running?: unknown } }[]
  }
}

export function createKubernetesDriver(config: SandboxConfig, place: KubernetesPlace, deps: { envdBinary?: () => Promise<Buffer> } = {}): Driver {
  const { cluster } = place
  const envdBinary = deps.envdBinary ?? (() => {
    const docker = dockerClient(config, undefined)
    return loadEnvdBinary(docker, config.envdImage, createEnsureImage(docker), 'linux/amd64')
  })
  const auth = (): Record<string, string> => (cluster.token ? { authorization: `Bearer ${cluster.token()}` } : {})
  const ns = `/api/v1/namespaces/${place.namespace}`
  const pods = `${ns}/pods`
  const claims = `${ns}/persistentvolumeclaims`

  /** Undefined when it is not there. */
  async function ask<T>(method: string, path: string, what: string, json?: unknown, also: number[] = []): Promise<T | undefined> {
    const a = await send(cluster.target, method, path, { headers: { ...auth(), ...(method === 'PATCH' ? { 'content-type': 'application/apply-patch+yaml' } : {}) }, ...(json === undefined ? {} : { json }) })
    if (a.status === 404 || also.includes(a.status)) return undefined
    if (a.status < 300) return jsonOf(a) as T
    if (a.status === 401) throw new Error('the cluster refused the sign-in')
    const why = scrub(cluster.target, String(jsonOf(a).message ?? '')).slice(0, 300)
    if (a.status === 429 || a.status >= 500) throw new TransientPlaceError(`the cluster is busy (HTTP ${String(a.status)}) while ${what}`)
    throw new Error(`${what} failed (HTTP ${String(a.status)})${why ? `: ${why}` : ''}`)
  }

  const nameOf = (id: string): string => {
    const name = `agentry-${id.toLowerCase().replace(/[^a-z0-9]+/gu, '-')}`
    if (name.length > 60 || name.endsWith('-')) throw new Error('invalid sandbox id')
    return name
  }
  const podOf = (handle: Handle): string => {
    if (!handle.pod || !/^agentry-[a-z0-9-]+$/u.test(handle.pod)) throw new Error('this sandbox has no pod recorded')
    return handle.pod
  }

  /** Runs a command in the pod with `input`, of which it must know the length: input cannot be closed on older clusters. */
  async function exec(pod: string, script: string, input?: Buffer): Promise<void> {
    const q = new URLSearchParams([['command', 'sh'], ['command', '-c'], ['command', script], ['stdin', String(input !== undefined)], ['stdout', 'true'], ['stderr', 'true']])
    const ws = await openSocket(cluster.target, `${pods}/${pod}/exec?${q.toString()}`, { headers: auth(), protocols: ['v4.channel.k8s.io'] })
    let said = ''
    let result: { status?: string; message?: string } | undefined
    const stream = socketStream(ws, {
      encode: (d) => Buffer.concat([Buffer.from([0]), d]),
      decode: (f) => {
        if (f[0] === 3) {
          result = JSON.parse(f.subarray(1).toString('utf8')) as typeof result
          return 'end'
        }
        said = (said + f.subarray(1).toString('utf8')).slice(-300)
        return undefined
      },
    })
    const limit = setTimeout(() => stream.destroy(new Error('no answer within 3 minutes')), 180_000)
    try {
      await new Promise<void>((resolve, reject) => {
        stream.on('end', resolve)
        stream.on('error', reject)
        stream.on('close', resolve)
        stream.resume()
        if (input) stream.write(input)
      })
    } finally {
      clearTimeout(limit)
      stream.destroy()
    }
    if (result?.status !== 'Success') throw new Error(said.trim() || result?.message || 'the connection ended')
  }

  async function connect(pod: string, port: number): Promise<Duplex> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('invalid port')
    const ws = await openSocket(cluster.target, `${pods}/${pod}/portforward?ports=${String(port)}`, { headers: auth(), protocols: ['v4.channel.k8s.io'] })
    // The first frame of each channel only repeats the port.
    const begun = [false, false]
    return socketStream(ws, {
      encode: (d) => Buffer.concat([Buffer.from([0]), d]),
      decode: (f) => {
        const channel = f[0] === 1 ? 1 : 0
        if (!begun[channel]) {
          begun[channel] = true
          return undefined
        }
        if (channel === 1) throw new Error(`port ${String(port)}: ${f.subarray(1).toString('utf8').slice(0, 200)}`)
        return f.subarray(1)
      },
    })
  }
  const reaches = createReaches((pod) => listenFor(() => connect(pod, ENVD_PORT)))

  async function rules(): Promise<void> {
    if (!(await ask('GET', ns, 'reading the namespace', undefined, [403]))) await ask('POST', '/api/v1/namespaces', 'making the namespace', { apiVersion: 'v1', kind: 'Namespace', metadata: { name: place.namespace } }, [403, 409])
    const dns = [{ port: 53, protocol: 'UDP' }, { port: 53, protocol: 'TCP' }]
    const egress = [
      { to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } } }, { ipBlock: { cidr: '169.254.20.10/32' } }], ports: dns },
      { to: [{ ipBlock: { cidr: '0.0.0.0/0', except: BLOCKED_RANGES } }] },
    ]
    for (const mode of ['open', 'off']) {
      const name = `agentry-${mode}`
      await ask('PATCH', `/apis/networking.k8s.io/v1/namespaces/${place.namespace}/networkpolicies/${name}?fieldManager=agentry-sandbox&force=true`, 'setting the network rules', {
        apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name },
        spec: { podSelector: { matchLabels: { [NET]: mode } }, policyTypes: ['Ingress', 'Egress'], ingress: [], egress: mode === 'open' ? egress : [] },
      })
    }
  }

  const problemOf = (p: Pod): string | undefined => {
    const waiting = p.status?.containerStatuses?.[0]?.state?.waiting
    if (waiting && /^(ErrImagePull|ImagePullBackOff|InvalidImageName|CreateContainerConfigError|CreateContainerError|RunContainerError)$/u.test(waiting.reason ?? '')) return waiting.message ?? waiting.reason
    if (p.status?.phase === 'Failed' || p.status?.phase === 'Succeeded') return p.status.message ?? 'the pod ended'
    return undefined
  }

  /** Deletes it and waits until it is gone: a volume that is still going would otherwise be taken for a kept one. */
  async function remove(path: string, what: string): Promise<void> {
    await ask('DELETE', `${path}?gracePeriodSeconds=5`, `deleting ${what}`)
    for (let i = 0; i < 120; i++) {
      if (!(await ask('GET', path, `reading ${what}`))) return
      await sleep(500)
    }
    throw new Error(`the cluster did not delete ${what} within a minute`)
  }
  async function gone(pod: string): Promise<void> {
    reaches.drop(pod)
    await remove(`${pods}/${pod}`, 'the pod')
  }
  const dropClaim = (pod: string) => remove(`${claims}/${pod}`, 'the volume')

  async function launch(id: string, owner: string, spec: TemplateSpec, ctx: StartContext): Promise<void> {
    const pod = nameOf(id)
    const workspace = spec.workspacePath ?? '/workspace'
    const { cpus = config.resources.cpus, memoryMb = Math.round(config.resources.memoryBytes / 1024 / 1024) } = spec.resources ?? {}
    await ask('POST', pods, 'making the pod', {
      apiVersion: 'v1', kind: 'Pod',
      metadata: { name: pod, labels: { [LABEL]: 'true', [NET]: networkModeOf(spec) === 'off' ? 'off' : 'open' }, annotations: { [ID]: id, [OWNER]: owner } },
      spec: {
        restartPolicy: 'Never',
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        // The pod's own first process then cleans up after programs that ended.
        shareProcessNamespace: true,
        terminationGracePeriodSeconds: 5,
        ...(place.runtimeClass ? { runtimeClassName: place.runtimeClass } : {}),
        containers: [{
          name: 'sandbox',
          image: spec.image ?? config.defaultImage,
          command: ['sh', '-c', `until [ -e /opt/agentry/envd ]; do sleep 0.2; done; exec /opt/agentry/envd --isnotfc --no-cgroups --port ${String(ENVD_PORT)}`],
          workingDir: '/',
          securityContext: { runAsUser: 0, runAsNonRoot: false, privileged: false, capabilities: { drop: ['ALL'], add: CAP_ADD }, seccompProfile: { type: 'RuntimeDefault' } },
          // Requests equal the limits (which this means when only limits are given). A pod that asks for less gets a high
          // out-of-memory score, which envd may not lower for the programs it starts, and then none starts.
          resources: { limits: { cpu: String(cpus), memory: `${String(memoryMb)}Mi` } },
          volumeMounts: [{ name: 'workspace', mountPath: workspace }],
        }],
        volumes: [{ name: 'workspace', persistentVolumeClaim: { claimName: pod } }],
      },
    })
    ctx.progress?.({ stage: 'pulling_image' })
    const until = Date.now() + START_TIMEOUT_MS
    for (let bad = 0; ; ) {
      const p = await ask<Pod>('GET', `${pods}/${pod}`, 'reading the pod')
      if (!p) throw new Error('the pod was deleted while it started')
      if (p.status?.containerStatuses?.[0]?.state?.running) break
      const problem = problemOf(p)
      // An image that cannot be fetched is tried again by the cluster; a few looks tell a slow registry from a wrong name.
      bad = problem ? bad + 1 : 0
      if (bad > 10) throw new Error(`the pod did not start: ${problem!.slice(0, 300)}`)
      if (Date.now() > until) throw new Error(`the pod did not start within ${String(START_TIMEOUT_MS / 60_000)} minutes${p.status?.conditions?.find((c) => c.status === 'False')?.message ? `: ${p.status.conditions.find((c) => c.status === 'False')!.message!}` : ''}`)
      await sleep(500)
    }
    ctx.progress?.({ stage: 'starting' })
    const binary = await envdBinary()
    await exec(pod, `mkdir -p /opt/agentry && head -c ${String(binary.length)} > /opt/agentry/.envd && chmod 755 /opt/agentry/.envd && mv /opt/agentry/.envd /opt/agentry/envd`, binary).catch((e: unknown) => { throw new Error(`envd could not be put into the pod: ${(e as Error).message}`) })
    const reach = await reaches.of(pod)
    const deadline = Date.now() + config.startTimeoutMs
    while (!(await createEnvdClient({ baseUrl: reach.baseUrl, accessToken: '' }).health(AbortSignal.timeout(3_000)).catch(() => false))) {
      if (Date.now() > deadline) throw new Error('envd did not answer in the pod')
      await sleep(250)
    }
  }

  return {
    kind: 'kubernetes',
    capabilities: { persistent: true, reset: true, keepFilesOnReset: true, isolated: true, runsIn: place.runtimeClass ? null : 'container', network: true, networkModes: ['open', 'off'], isolation: ['standard'], resources: true, gpu: false, envdBuiltIn: false, runsAsRoot: true, templateFields: ['image', 'packages', 'setupCommands', 'env', 'network', 'files', 'resources'] },

    async probe() {
      try {
        const v = await ask<{ gitVersion?: string }>('GET', '/version', 'reading the version')
        await ask('GET', `${pods}?limit=1`, 'listing pods')
        return { ok: true, version: `Kubernetes ${v?.gitVersion ?? ''}`.trim() }
      } catch (e) {
        return { ok: false, reason: (e as Error).message }
      }
    },

    async create(id, owner, spec, ctx) {
      const pod = nameOf(id)
      await rules()
      const claim = await ask('POST', claims, 'making the volume', {
        apiVersion: 'v1', kind: 'PersistentVolumeClaim',
        metadata: { name: pod, labels: { [LABEL]: 'true' }, annotations: { [ID]: id, [OWNER]: owner } },
        spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: `${String(place.storageGb)}Gi` } }, ...(place.storageClass ? { storageClassName: place.storageClass } : {}) },
      }, [409])
      try {
        await launch(id, owner, spec, ctx)
      } catch (e) {
        await gone(pod).catch(() => {})
        if (claim) await dropClaim(pod).catch(() => {})
        throw e
      }
      return { pod, owner, provisioned: 'false', ...(claim ? {} : { recreated: 'true' }) }
    },

    async start(id, handle, spec, ctx) {
      const pod = podOf(handle)
      if (await ask('GET', `${pods}/${pod}`, 'reading the pod')) await gone(pod)
      await rules()
      try {
        await launch(id, handle.owner ?? '', spec, ctx)
      } catch (e) {
        await gone(pod).catch(() => {})
        throw e
      }
      const { dsh: _d, ...rest } = handle
      return { ...rest, provisioned: 'false', recreated: 'true' }
    },

    stop: (handle) => gone(podOf(handle)),

    async destroy(id, _handle, { keepWorkspace }) {
      const pod = nameOf(id)
      await gone(pod)
      if (!keepWorkspace) await dropClaim(pod)
    },

    async status(handle) {
      if (!handle.pod) return 'missing'
      const pod = podOf(handle)
      const p = await ask<Pod>('GET', `${pods}/${pod}`, 'reading the pod')
      if (p?.status?.phase === 'Running' && !p.metadata.deletionTimestamp) return 'running'
      return (await ask('GET', `${claims}/${pod}`, 'reading the volume')) ? 'stopped' : 'missing'
    },

    envdEndpoint: async (handle) => ({ baseUrl: (await reaches.of(podOf(handle))).baseUrl }),
    portConnect: (handle, port) => connect(podOf(handle), port),

    async listManaged() {
      const found = await ask<{ items?: Pod[] }>('GET', `${claims}?labelSelector=${encodeURIComponent(LABEL)}`, 'listing volumes')
      return (found?.items ?? []).flatMap((c) => {
        const { [ID]: id, [OWNER]: owner = '' } = c.metadata.annotations ?? {}
        return id ? [{ id, owner, handle: { pod: c.metadata.name, owner } }] : []
      })
    },

    async close() {
      reaches.closeAll()
    },
  }
}

export function kubernetesFactory(config: SandboxConfig): DriverFactory {
  return ({ config: c }, secrets) => {
    const name = (key: string): string | undefined => {
      const v = text(c[key])?.trim()
      if (v !== undefined && !/^[a-z0-9]([a-z0-9.-]{0,61}[a-z0-9])?$/u.test(v)) throw new Error(`${key} is not a valid name`)
      return v
    }
    const gb = c.storage_gb === undefined ? 10 : Number(c.storage_gb)
    if (!Number.isInteger(gb) || gb < 1 || gb > 10_000) throw new Error('storage_gb must be a whole number from 1 to 10000')
    const [storageClass, runtimeClass] = [name('storage_class'), name('runtime_class')]
    return createKubernetesDriver(config, {
      cluster: secrets.kubeconfig ? readKubeconfig(secrets.kubeconfig) : ownCluster(),
      namespace: name('namespace') ?? 'agentry-sandboxes',
      storageGb: gb,
      ...(storageClass ? { storageClass } : {}),
      ...(runtimeClass ? { runtimeClass } : {}),
    })
  }
}
