/**
 * Service entry point: config, Postgres (migrated), the Docker backend with
 * its network guard, startup reconciliation, the HTTP server, and the idle
 * sweep. SIGTERM stops accepting requests and closes the pool; sandboxes keep
 * running and are adopted again on the next start.
 */
import Docker from 'dockerode'
import { mkdir } from 'node:fs/promises'
import pg from 'pg'
import { createDockerDriver, dockerClient } from './places/drivers/docker.ts'
import { dockerSshFactory } from './places/drivers/docker-ssh.ts'
import { dockerSbxFactory } from './places/drivers/docker-sbx.ts'
import { daytonaFactory } from './places/drivers/daytona.ts'
import { e2bFactory } from './places/drivers/e2b.ts'
import { kubernetesFactory } from './places/drivers/kubernetes.ts'
import { podmanFactory } from './places/drivers/podman.ts'
import { proxmoxFactory } from './places/drivers/proxmox.ts'
import { sshMachineFactory } from './places/drivers/ssh-machine.ts'
import { createThisComputerDriver } from './places/drivers/this-computer.ts'
import { createPlaceRegistry, LOCAL_PLACE_ID } from './places/registry.ts'
import { createNetworkGuard } from './backends/network-guard.ts'
import { createEnsureImage } from './places/images.ts'
import { ConfigError, loadConfig } from './config.ts'
import { createServer } from './http/server.ts'
import { createSandboxService } from './sandboxes.ts'
import { migrate } from './store/migrate.ts'
import { createPostgresStore } from './store/postgres.ts'
import { createSqliteStore } from './store/sqlite.ts'
import type { Store } from './store/types.ts'

const log = (msg: string, extra?: unknown) => console.log(`[agentry-sandbox] ${msg}${extra === undefined ? '' : ` ${JSON.stringify(extra)}`}`)

const THIS_COMPUTER = 'this-computer'

async function openStore(url: string): Promise<Store> {
  if (url.startsWith('sqlite:')) return createSqliteStore(url.slice('sqlite:'.length))
  const pool = new pg.Pool({ connectionString: url })
  const applied = await migrate(pool)
  if (applied.length > 0) log('migrated', applied)
  return createPostgresStore(pool)
}

async function main(): Promise<void> {
  const config = loadConfig(process.env)
  const host = process.env.AGENTRY_SANDBOX_HOST?.trim() || '127.0.0.1'
  const store = await openStore(config.databaseUrl)
  const { thisComputerDir } = config
  if (thisComputerDir !== null) {
    await mkdir(thisComputerDir, { recursive: true, mode: 0o700 })
    if (!(await store.places.get(THIS_COMPUTER))) {
      const t = Date.now()
      await store.places.insert({ id: THIS_COMPUTER, name: 'This computer (not isolated)', kind: THIS_COMPUTER, config: {}, secrets: null, enabled: true, isDefault: false, maxRunning: null, gpus: null, createdAt: t, updatedAt: t })
    }
  }
  if (config.hostedOnly && (await store.places.get(LOCAL_PLACE_ID))?.enabled !== false) {
    const t = Date.now()
    await store.places.delete(LOCAL_PLACE_ID)
    await store.places.insert({ id: LOCAL_PLACE_ID, name: 'Local Docker', kind: 'docker', config: {}, secrets: null, enabled: false, isDefault: false, maxRunning: null, gpus: null, createdAt: t, updatedAt: t })
  }
  const docker = config.hostedOnly ? dockerClient(config) : new Docker()
  const guard = createNetworkGuard(docker, config, createEnsureImage(docker))
  const local = createDockerDriver(config, guard, docker, docker, { ensure: createEnsureImage(docker) })
  const places = await createPlaceRegistry({ store, config, local, drivers: { e2b: e2bFactory({ dshRuntimeImage: config.dshRuntimeImage }), daytona: daytonaFactory(config), 'docker-ssh': dockerSshFactory(config), 'docker-sbx': dockerSbxFactory(config), kubernetes: kubernetesFactory(config), podman: podmanFactory(config), proxmox: proxmoxFactory(config), 'ssh-machine': sshMachineFactory(config, { local: docker }), ...(thisComputerDir !== null ? { [THIS_COMPUTER]: () => createThisComputerDriver({ root: thisComputerDir, secret: config.secret }) } : {}) }, probeTtlMs: 30_000, probeTimeoutMs: 5_000 })
  const service = createSandboxService({ store, places, config })
  await service.loadSettings()
  await service.recoverSnapshots()

  // GPUs are looked for once here (not per request) and remembered.
  const found = await local.discoverGpus?.().catch(() => [])
  if (found && found.length > 0) log('gpus', found.map((g) => g.name))
  const available = await local.probe()
  log(available.ok ? `docker ${available.version}` : `docker unavailable: ${available.reason}`)
  // Reconciles every place that answers; one that does not is skipped.
  log('reconciled', await service.reconcile())
  if (available.ok) {
    // Rules left by crashed or removed sandboxes would block a later container that reuses the IP.
    const active = (await docker.listContainers({ all: true, filters: { label: ['agentry.managed=true'] } })).map((c) => c.Id)
    await guard.prune(active).catch((e: unknown) => log('rule prune failed', String(e)))
  }

  // Fills the warm pool in the background (when AGENTRY_SANDBOX_WARM_POOL is set).
  void service.refillPool()

  const server = createServer({ config, service, store, places })
  await new Promise<void>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => reject(e.code === 'EADDRINUSE' ? new ConfigError(`port ${String(config.port)} is already in use; set AGENTRY_SANDBOX_PORT to another one`) : e))
    server.listen(config.port, host, resolve)
  })
  if (config.adminKeyHashes.length > 0) log(`sign in with an admin key on http://${host}:${String(config.port)}/ to manage the service`)
  log(`listening on http://${host}:${String(config.port)} (envd reach: ${config.envdReach}, runtime: ${config.runtime}, egress guard: ${config.egress ? 'on' : 'off'}, limits: ${JSON.stringify({ ...service.limits(), owners: Object.keys(service.limits().owners).length })})`)

  const sweep = setInterval(() => {
    void service
      .sweepIdle()
      .then((stopped) => {
        if (stopped.length > 0) log('stopped idle sandboxes', stopped)
      })
      .catch((e: unknown) => log('idle sweep failed', String(e)))
    void service
      .sweepSnapshots()
      .then((gone) => {
        if (gone.length > 0) log('removed expired snapshots', gone)
      })
      .catch((e: unknown) => log('snapshot sweep failed', String(e)))
    void service
      .sweepStopped()
      .then((gone) => {
        for (const s of gone) log(`deleted stopped sandbox ${s.id}, last used ${new Date(s.lastUsedAt).toISOString()}`)
      })
      .catch((e: unknown) => log('stopped sandbox cleanup failed', String(e)))
  }, 60_000)

  // What "only these sites" sandboxes reached: read from the egress proxies into the store.
  const netLog = setInterval(() => {
    void service.collectNetworkLog().catch((e: unknown) => log('network log read failed', String(e)))
  }, 15_000)

  const shutdown = () => {
    log('shutting down')
    clearInterval(sweep)
    clearInterval(netLog)
    const closed = new Promise<void>((resolve) => server.close(() => resolve()))
    // Programs on this computer end with the service; containers keep running.
    void Promise.allSettled(places.list().map((p) => p.driver.close?.()))
      .then(() => closed)
      .then(() => store.close())
      .then(() => process.exit(0))
    setTimeout(() => process.exit(0), 10_000).unref()
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

main().catch((e: unknown) => {
  console.error(e instanceof ConfigError ? `[agentry-sandbox] config: ${e.message}` : e)
  process.exit(1)
})
