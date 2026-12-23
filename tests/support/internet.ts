import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { expect } from 'vitest'

const SITES = ['https://example.com', 'https://github.com']
const get = (url: string) => `curl -s -o /dev/null --max-time 6 -w '%{http_code} %{remote_ip} dns=%{time_namelookup} connect=%{time_connect} %{errormsg}' ${url} || true`

/**
 * Checks that a sandbox reaches the internet: one of two sites, since one that does not answer says nothing about the
 * sandbox. When neither does, the error says what curl said there and on this machine, which has no rules in its way.
 */
export async function reachesInternet(sh: (script: string) => Promise<string>): Promise<void> {
  const said: string[] = [(await sh('grep ExtServers /etc/resolv.conf || true')).trim()]
  for (let round = 0; round < 3; round++) {
    for (const url of SITES) {
      const inside = await sh(get(url))
      if (/^[23]\d\d /u.test(inside)) {
        if (said.length > 1) console.log(`needed more than one try:\n${said.join('\n')}`)
        return
      }
      const { stdout: here } = await promisify(execFile)('sh', ['-c', get(url)])
      said.push(`${url}: in the sandbox "${inside.trim()}", on this machine "${here.trim()}"`)
    }
  }
  expect.fail(`the sandbox does not reach the internet\n${said.join('\n')}`)
}
