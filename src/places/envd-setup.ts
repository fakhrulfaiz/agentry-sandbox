/** Putting envd into a machine that only offers a root shell, and starting it there. */
import { sq } from '../envd/run.ts'
import { createEnvdClient } from '../envd/client.ts'

export const ENVD_PORT = 49_983
export const ENVD_PATH = '/opt/agentry/envd'

/** Runs a script as root there. With `input`, exactly that many bytes come on its standard input. */
export type RootShell = (script: string, input?: Buffer) => Promise<{ code: number; text: string }>

export async function startEnvd(shell: RootShell, binary: () => Promise<Buffer>, opts: { guard?: boolean } = {}): Promise<void> {
  const must = async (script: string, what: string, input?: Buffer) => {
    const r = await shell(script, input)
    if (r.code !== 0) throw new Error(`${what} failed: ${r.text.trim().slice(-300) || `exit ${String(r.code)}`}`)
    return r.text
  }
  if ((await shell(`test -x ${ENVD_PATH}`)).code !== 0) {
    const machine = (await must('uname -m', 'reading the processor')).trim()
    if (machine !== 'x86_64') throw new Error(`only amd64 machines are supported, this one is ${machine.slice(0, 40)}`)
    const data = await binary()
    await must(`mkdir -p /opt/agentry && head -c ${String(data.length)} > ${ENVD_PATH}.new && chmod 755 ${ENVD_PATH}.new && mv ${ENVD_PATH}.new ${ENVD_PATH}`, 'installing envd', data)
  }
  // envd listens on every address and trusts the first caller. Where others could reach the machine, it does not start without this rule.
  if (opts.guard) {
    const rule = `INPUT ! -i lo -p tcp --dport ${String(ENVD_PORT)} -j DROP`
    await must(`for t in iptables ip6tables; do if [ $t = ip6tables ] && [ ! -e /proc/net/if_inet6 ]; then continue; fi; $t -C ${rule} 2>/dev/null || $t -I ${rule} || exit 1; done`, 'closing the port of envd (iptables is needed)')
  }
  await must(`sh -c ${sq(`nohup setsid ${ENVD_PATH} --isnotfc --no-cgroups --port ${String(ENVD_PORT)} </dev/null >/dev/null 2>&1 &`)}`, 'starting envd')
}

export async function envdAnswers(baseUrl: string, timeoutMs: number): Promise<void> {
  const until = Date.now() + timeoutMs
  while (!(await createEnvdClient({ baseUrl, accessToken: '' }).health(AbortSignal.timeout(5_000)).catch(() => false))) {
    if (Date.now() > until) throw new Error(`envd did not answer within ${String(Math.round(timeoutMs / 1000))} s`)
    await new Promise((r) => setTimeout(r, 300))
  }
}
