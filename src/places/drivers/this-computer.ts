/**
 * This computer, with no container: commands run as the user the service runs as, in a folder. There is NO isolation,
 * so the kind exists only with `AGENTRY_SANDBOX_THIS_COMPUTER=on`. Linux and macOS.
 *
 * Each sandbox has a folder `<root>/<id>` with its `meta.json` and, unless the caller named a folder of their own, its
 * `workspace`. Deleting a sandbox removes only that folder: a folder the caller named is never removed. The server of
 * a running sandbox lives in this process, so after a restart of the service its sandboxes are stopped.
 */
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { arch, release, type, userInfo } from 'node:os'
import { join } from 'node:path'
import { startLocalEnvd, type LocalEnvd } from '../../envd/local-server.ts'
import { envdToken } from '../../envd/token.ts'
import type { Driver, Handle } from '../driver.ts'

const ID = /^[A-Za-z0-9_-]{1,64}$/

export function createThisComputerDriver(opts: { root: string; secret: string }): Driver {
  const running = new Map<string, LocalEnvd>()
  const login = userInfo().username
  const dirOf = (id: string) => {
    if (!ID.test(id)) throw new Error('invalid sandbox id')
    return join(opts.root, id)
  }
  const ownWorkspace = (id: string) => join(dirOf(id), 'workspace')
  const exists = (path: string) => stat(path).then(() => true, () => false)

  async function run(id: string, workspace: string): Promise<Handle> {
    await mkdir(workspace, { recursive: true })
    if (!running.has(id)) running.set(id, await startLocalEnvd({ token: envdToken(opts.secret, id), workdir: workspace }))
    return { id, workspace }
  }
  async function end(id: string | undefined): Promise<void> {
    const server = id === undefined ? undefined : running.get(id)
    if (!server) return
    running.delete(id!)
    await server.close()
  }

  return {
    kind: 'this-computer',
    capabilities: { persistent: true, reset: false, keepFilesOnReset: false, isolated: false, runsIn: 'host', network: false, networkModes: ['open'], isolation: ['standard'], resources: false, gpu: false, envdBuiltIn: true, runsAsRoot: false, templateFields: ['setupCommands', 'env', 'files'] },
    fieldHints: { packages: 'install them on this computer yourself', image: 'nothing here runs in a container' },
    agentUser: login,
    envdUser: () => login,
    defaultWorkspace: ownWorkspace,

    async probe() {
      if (process.platform === 'win32') return { ok: false, reason: 'running without a container is not available on Windows yet; use Docker' }
      return { ok: true, version: `${type()} ${release()} ${arch()}` }
    },
    // Agentry's own tools for this computer run in Agentry; nothing is installed here.
    async dshRuntime() {
      return null
    },

    async create(id, owner, spec) {
      const workspace = spec.workspacePath ?? ownWorkspace(id)
      await mkdir(dirOf(id), { recursive: true, mode: 0o700 })
      await writeFile(join(dirOf(id), 'meta.json'), JSON.stringify({ id, owner, workspace }), { mode: 0o600 })
      return run(id, workspace)
    },
    async start(id, handle) {
      if (!(await exists(dirOf(id)))) throw new Error(`the folder of sandbox ${id} is gone`)
      return { ...handle, ...(await run(id, handle.workspace ?? ownWorkspace(id))) }
    },
    stop: (handle) => end(handle.id),
    async destroy(id, _handle, { keepWorkspace }) {
      const dir = dirOf(id)
      await end(id)
      if (!keepWorkspace) await rm(dir, { recursive: true, force: true })
    },
    async status(handle) {
      if (!handle.id) return 'missing'
      if (running.has(handle.id)) return 'running'
      return (await exists(dirOf(handle.id))) ? 'stopped' : 'missing'
    },
    async envdEndpoint(handle) {
      const server = running.get(handle.id ?? '')
      if (!server) throw new Error('the sandbox is not running')
      return { baseUrl: server.baseUrl }
    },
    async portConnect(_handle, port) {
      return connect(port, '127.0.0.1')
    },
    async listManaged() {
      const out: { id: string; owner: string; handle: Handle }[] = []
      for (const id of await readdir(opts.root).catch(() => [] as string[])) {
        try {
          const m = JSON.parse(await readFile(join(dirOf(id), 'meta.json'), 'utf8')) as { id: string; owner: string; workspace: string }
          if (m.id === id) out.push({ id, owner: m.owner, handle: { id, workspace: m.workspace } })
        } catch {
          // Not a sandbox of ours.
        }
      }
      return out
    },
    async close() {
      await Promise.all([...running.keys()].map(end))
    },
  }
}
