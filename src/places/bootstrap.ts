/**
 * The shared bootstrap: what every place does once envd answers, whatever
 * runs the machine.
 *
 * First start provisions through envd as root: the `agent` user with
 * passwordless sudo, template packages (apt or apk), template files, then the
 * template's setup commands as `agent` in the workspace. Later starts only
 * `/init` as `agent`, so whatever the agent installed is still there. DSH's
 * runtime is copied through envd whenever the sandbox does not carry the
 * current runtime ref.
 */
import type { Layer } from '../backends/registry-files.ts'
import { createEnvdClient } from '../envd/client.ts'
import { runInEnvd, sq } from '../envd/run.ts'
import { envdToken } from '../envd/token.ts'
import type { ProgressUpdate, TemplateSpec } from '../store/types.ts'
import { markerPath } from './template-cache.ts'
import type { Driver, Handle } from './driver.ts'

const DEFAULT_WORKSPACE = '/workspace'
const workspaceOf = (spec: TemplateSpec) => spec.workspacePath ?? DEFAULT_WORKSPACE
const AGENT = 'agent'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** An image's own start script, run on every start of a sandbox when present. */
const ON_START = '/etc/agentry/on-start'
const DSH_DIR = '/opt/agentry/dsh'
const DSH_REF_FILE = `${DSH_DIR}/.agentry-ref`

export interface BootstrapOptions {
  /** The service secret envd tokens derive from. */
  secret: string
  /** The DSH runtime as a tar rooted at `dsh/` (Docker's archive format), or null for none. */
  dshRuntime: (() => Promise<Buffer>) | null
  startTimeoutMs: number
  /** Identifies the runtime in `handle.dsh` so it is copied once per ref (default `dsh`). */
  dshRef?: string
  /** The vendor browsers the admin allows (default none). With the sandbox's own choice they set AGENTRY_DESKTOP_BROWSER and AGENTRY_DESKTOP_FIREFOX for /etc/agentry/on-start. */
  allowedBrowsers?: () => readonly string[]
  /** Called as setup moves through its stages (the service stores it on the sandbox record). */
  progress?: (p: ProgressUpdate) => void
}

/** A package server that says nothing for 20 seconds is given up, after two more tries. */
const APT = 'apt-get -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 -o Acquire::Retries=2'
/** One step of the setup, such as all packages or one setup command. */
const STEP_MS = 600_000

/** The script that makes `agent` (uid 1000) with passwordless sudo, on Debian-like or Alpine images, and owns the workspace. */
const ensureAgent = (WORKSPACE: string) => `
set -e
if command -v apt-get >/dev/null 2>&1; then PM=apt; elif command -v apk >/dev/null 2>&1; then PM=apk; else PM=none; fi
if ! command -v sudo >/dev/null 2>&1; then
  if [ "$PM" = apt ]; then ${APT} update -qq && DEBIAN_FRONTEND=noninteractive ${APT} install -y -qq sudo >/dev/null
  elif [ "$PM" = apk ]; then apk add --no-cache -q sudo
  fi
fi
if ! id -u ${AGENT} >/dev/null 2>&1; then
  if command -v useradd >/dev/null 2>&1; then useradd -m -u 1000 -s /bin/sh ${AGENT} 2>/dev/null || useradd -m -s /bin/sh ${AGENT}
  else adduser -D -u 1000 -s /bin/sh ${AGENT} 2>/dev/null || adduser -D -s /bin/sh ${AGENT}
  fi
fi
mkdir -p /etc/sudoers.d
printf '${AGENT} ALL=(ALL) NOPASSWD:ALL\\n' > /etc/sudoers.d/${AGENT}
chmod 0440 /etc/sudoers.d/${AGENT}
mkdir -p ${sq(WORKSPACE)}
chown ${AGENT}: ${sq(WORKSPACE)}
`

function installScript(packages: string[]): string {
  const list = packages.map(sq).join(' ')
  return `set -e
if command -v apt-get >/dev/null 2>&1; then ${APT} update -qq && DEBIAN_FRONTEND=noninteractive ${APT} install -y -qq ${list} >/dev/null
elif command -v apk >/dev/null 2>&1; then apk add --no-cache -q ${list}
else echo "no supported package manager (apt-get or apk) in this image" >&2; exit 1; fi`
}


async function waitHealthy(driver: Driver, handle: Handle, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let last = 'not started'
  for (;;) {
    try {
      const ep = await driver.envdEndpoint(handle)
      try {
        if (await createEnvdClient({ baseUrl: ep.baseUrl, accessToken: ep.token ?? '', ...(ep.headers ? { headers: ep.headers } : {}) }).health(AbortSignal.timeout(2_000))) return
        last = 'health check failed'
      } finally {
        ep.release?.()
      }
    } catch (e) {
      last = (e as Error).message
    }
    if (Date.now() >= deadline) throw new Error(`envd did not become healthy within ${String(timeoutMs)} ms (${last})`)
    await sleep(250)
  }
}

/**
 * Brings a machine whose envd answers to ready: provisions on first start,
 * copies the DSH runtime when stale, and leaves envd initialised as `agent`.
 * Returns the handle marked `provisioned` with the runtime ref.
 */
export async function bootstrap(driver: Driver, id: string, handle: Handle, spec: TemplateSpec, opts: BootstrapOptions): Promise<Handle> {
  await waitHealthy(driver, handle, opts.startTimeoutMs)
  const ep = await driver.envdEndpoint(handle)
  try {
    const accessToken = ep.token ?? envdToken(opts.secret, id)
    const envd = createEnvdClient({ baseUrl: ep.baseUrl, accessToken, ...(ep.headers ? { headers: ep.headers } : {}) })
    const agent = driver.agentUser ?? AGENT
    const envVars = { ...driver.envdEnv?.(handle), ...spec.env }
    const base = { accessToken, defaultWorkdir: workspaceOf(spec), ...(Object.keys(envVars).length > 0 ? { envVars } : {}) }
    // The runtime comes from the place's own daemon (its architecture), else from the service's source.
    const source: DshSource | null = driver.dshRuntime ? await driver.dshRuntime() : opts.dshRuntime ? { arch: '', tar: opts.dshRuntime } : null
    const baseRef = opts.dshRef ?? 'dsh'
    const ref = source?.arch ? `${baseRef}@${source.arch}` : baseRef
    const first = handle.provisioned !== 'true'
    // A container recreated on its kept workspace (new GPUs) gets only the container-layer steps again.
    const workspaceKept = first && handle.recreated === 'true'
    const copyDsh = source !== null && handle.dsh !== ref
    const must = async (user: string, script: string, what: string, cwd?: string) => {
      // The workspace, where commands start otherwise, may not be there before root's first step made it.
      const at = cwd ?? (user === 'root' ? '/' : undefined)
      const began = Date.now()
      const r = await runInEnvd(envd, user, script, { ...(at ? { cwd: at } : {}), ...(spec.env ? { env: spec.env } : {}), timeoutMs: STEP_MS }).catch((e: unknown) => {
        if (Date.now() - began < STEP_MS) throw e
        throw new Error(`${what} took longer than ${String(STEP_MS / 60_000)} minutes and was stopped. Is the network slow, or does the command wait for something?`)
      })
      if (r.code !== 0) throw new Error(`${what} failed (exit ${String(r.code)}): ${(r.stderr || r.stdout).trim().slice(-500)}`)
    }
    const report = opts.progress ?? (() => {})
    if ((first || copyDsh) && driver.capabilities.runsAsRoot) await envd.init({ ...base, defaultUser: 'root' })
    // Template cache: a machine made from a cached base already has the agent user, the packages and the runtime.
    const cacheKey = handle.cacheKey
    const cached = first && !workspaceKept && handle.cache === 'hit' && cacheKey !== undefined && (await runInEnvd(envd, 'root', `test -f ${sq(markerPath(cacheKey))}`, { cwd: '/' })).code === 0
    if (first) await provisionBase(must, spec, agent, driver.agentUser !== undefined, cached, report)
    if (copyDsh) await installDsh(must, envd, id, ref, source!, report)
    // A miss saves the base before template files and setup commands touch the machine. The commit is awaited: it
    // pauses the container, and anything those steps wrote would otherwise leak into the shared image.
    if (first && !cached && handle.cache === 'miss' && cacheKey !== undefined && driver.commitCache && driver.agentUser === undefined) {
      await must('root', `mkdir -p /opt/agentry && : > ${sq(markerPath(cacheKey))}`, 'marking the template cache')
      await driver.commitCache(handle)
    }
    if (first) await provisionContent(must, envd, spec, workspaceKept, agent, report)
    report({ stage: 'finishing' })
    await envd.init({ ...base, defaultUser: agent })
    // Images may ship /etc/agentry/on-start (the desktop image starts its screen here). It runs on every start, in the
    // background as the agent: processes started through envd do not survive the machine being stopped.
    await runInEnvd(envd, agent, `if [ -x ${ON_START} ]; then setsid nohup ${ON_START} </dev/null >/dev/null 2>&1 & fi`, { cwd: workspaceOf(spec), timeoutMs: 30_000, env: { ...driver.envdEnv?.(handle), ...spec.env, ...desktopEnvFor(spec, opts.allowedBrowsers?.() ?? []) } }).catch(() => {})
    const { recreated: _r, cache: _c, cacheKey: _k, cacheBase: _b, ...rest } = handle
    return { ...rest, provisioned: 'true', ...(source !== null ? { dsh: ref } : {}) }
  } finally {
    ep.release?.()
  }
}

/**
 * Copies the DSH runtime to /opt/agentry/dsh. On a machine several sandboxes share this path, so: the tar goes to a
 * per-sandbox file in a root-owned directory (not /tmp), the copy is skipped when the installed runtime already has
 * this ref, and the swap runs under a lock, extracting beside the target and renaming it in. The runtime it replaces
 * is renamed to dsh.prev, not deleted, so a process still running from it is not pulled out from under.
 */
type DshSource = NonNullable<Awaited<ReturnType<NonNullable<Driver['dshRuntime']>>>>

/** Has the machine download a layer itself, which is faster than sending it from here. False when it cannot (no internet, no curl). */
async function fetchLayer(envd: ReturnType<typeof createEnvdClient>, { url, token, sha256 }: Layer, to: string): Promise<boolean> {
  const auth = token ? ` -H ${sq(`Authorization: Bearer ${token}`)}` : ''
  const script = `curl -fsSL --connect-timeout 10 --max-time 300${auth} -o ${sq(to)} ${sq(url)} && echo ${sq(`${sha256}  ${to}`)} | sha256sum -c - >/dev/null 2>&1`
  return runInEnvd(envd, 'root', script, { cwd: '/' }).then((r) => r.code === 0, () => false)
}

async function installDsh(must: Must, envd: ReturnType<typeof createEnvdClient>, id: string, ref: string, source: DshSource, report: (p: ProgressUpdate) => void): Promise<void> {
  const safe = id.replace(/[^A-Za-z0-9_-]/gu, '_')
  const tarPath = `/opt/agentry/.dsh-${safe}.tar`
  const tmp = `/opt/agentry/dsh.tmp-${safe}`
  await must('root', 'mkdir -p /opt/agentry', 'preparing /opt/agentry')
  const current = await runInEnvd(envd, 'root', `cat ${sq(DSH_REF_FILE)} 2>/dev/null`, { cwd: '/' })
  if (current.stdout.trim() === ref) return
  report({ stage: 'copying_runtime' })
  const layer = await source.layer?.()
  if (!layer || !(await fetchLayer(envd, layer, tarPath))) await envd.writeFile(tarPath, new Uint8Array(await source.tar()), 'root')
  const script = `set -e
exec 9>/opt/agentry/.dsh.lock
flock 9
if [ "$(cat ${sq(DSH_REF_FILE)} 2>/dev/null)" = ${sq(ref)} ]; then rm -f ${sq(tarPath)}; exit 0; fi
rm -rf ${sq(tmp)}
mkdir -p ${sq(tmp)}
tar ${layer ? '-xzf' : '-xf'} ${sq(tarPath)} -C ${sq(tmp)}${layer ? ` --strip-components=2 opt/agentry/dsh` : ''}
printf '%s\\n' ${sq(ref)} > ${sq(`${tmp}/dsh/.agentry-ref`)}
rm -rf /opt/agentry/dsh.prev
if [ -e ${DSH_DIR} ]; then mv ${DSH_DIR} /opt/agentry/dsh.prev; fi
mv ${sq(`${tmp}/dsh`)} ${DSH_DIR}
rm -rf ${sq(tmp)}
rm -f ${sq(tarPath)}`
  await must('root', script, 'installing the DSH runtime')
}

type Must = (user: string, script: string, what: string, cwd?: string) => Promise<void>

/** The agent user, workspace and template packages (what the template cache saves). `cached`: the machine already has them. */
async function provisionBase(must: Must, spec: TemplateSpec, agent: string, existingUser: boolean, cached: boolean, report: (p: ProgressUpdate) => void): Promise<void> {
  const WORKSPACE = workspaceOf(spec)
  if (existingUser || cached) {
    // A machine's own user (or a cached base, whose user exists): no user or sudoers entry is made; the fresh workspace volume is still handed to the agent.
    if (!cached) report({ stage: 'preparing' })
    await must('root', `set -e\nmkdir -p ${sq(WORKSPACE)}\nchown ${sq(`${agent}:`)} ${sq(WORKSPACE)}`, 'preparing the workspace')
    return
  }
  report({ stage: 'preparing' })
  await must('root', ensureAgent(WORKSPACE), 'creating the agent user')
  if (spec.packages && spec.packages.length > 0) {
    report({ stage: 'installing_packages' })
    await must('root', installScript(spec.packages), 'installing packages')
  }
}

/** Template files and setup commands live in the workspace volume; when it survived, running them again would clobber edits. */
async function provisionContent(must: Must, envd: ReturnType<typeof createEnvdClient>, spec: TemplateSpec, workspaceKept: boolean, agent: string, report: (p: ProgressUpdate) => void): Promise<void> {
  if (workspaceKept) return
  const WORKSPACE = workspaceOf(spec)
  if ((spec.files ?? []).length > 0) report({ stage: 'writing_files' })
  for (const file of spec.files ?? []) {
    const path = file.path.startsWith('/') ? file.path : `${WORKSPACE}/${file.path}`
    await must(agent, `mkdir -p "$(dirname ${sq(path)})"`, `preparing ${file.path}`)
    await envd.writeFile(path, new TextEncoder().encode(file.content), agent)
  }
  const commands = spec.setupCommands ?? []
  for (const [i, command] of commands.entries()) {
    report({ stage: 'running_setup', step: i + 1, steps: commands.length, detail: command.slice(0, 120) })
    await must(agent, command, `setup command "${command}"`, WORKSPACE)
  }
}

/**
 * What /etc/agentry/on-start learns about the browser: a vendor browser only when the sandbox chose it (env
 * AGENTRY_DESKTOP_BROWSER) and the admin allows it, else chromium; the extra Firefox app only when asked
 * (AGENTRY_DESKTOP_FIREFOX=1) and allowed.
 */
export function desktopEnvFor(spec: TemplateSpec, allowed: readonly string[]): Record<string, string> {
  const chose = spec.env?.AGENTRY_DESKTOP_BROWSER ?? ''
  const browser = ['chrome', 'edge', 'brave'].includes(chose) && allowed.includes(chose) ? chose : 'chromium'
  const firefox = spec.env?.AGENTRY_DESKTOP_FIREFOX === '1' && allowed.includes('firefox')
  return { AGENTRY_DESKTOP_BROWSER: browser, AGENTRY_DESKTOP_FIREFOX: firefox ? '1' : '0' }
}
