/** The few requests to Amazon EC2 that turn one machine on and off, signed here (Signature Version 4), so no SDK is needed. */
import { createHash, createHmac } from 'node:crypto'
import type { MachineState, Power } from './power.ts'
import { TransientPlaceError } from './driver.ts'
import { scrub, send, type Target } from './rest.ts'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const mac = (key: string | Buffer, s: string) => createHmac('sha256', key).update(s).digest()
const FORM = 'application/x-www-form-urlencoded; charset=utf-8'

/** The headers of a signed POST to `/`. */
export function signed(r: { host: string; region: string; service: string; body: string; keyId: string; secret: string; at: Date; contentType?: string }): Record<string, string> {
  const date = r.at.toISOString().replace(/[-:]|\.\d{3}/gu, '')
  const headers: Record<string, string> = { 'content-type': r.contentType ?? FORM, host: r.host, 'x-amz-date': date }
  const names = Object.keys(headers).join(';')
  const request = ['POST', '/', '', ...Object.entries(headers).map(([k, v]) => `${k}:${v}`), '', names, sha(r.body)].join('\n')
  const scope = `${date.slice(0, 8)}/${r.region}/${r.service}/aws4_request`
  const key = mac(mac(mac(mac(`AWS4${r.secret}`, date.slice(0, 8)), r.region), r.service), 'aws4_request')
  const signature = mac(key, ['AWS4-HMAC-SHA256', date, scope, sha(request)].join('\n')).toString('hex')
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${r.keyId}/${scope}, SignedHeaders=${names}, Signature=${signature}` }
}

const pick = (xml: string, tag: string) => new RegExp(`<${tag}>([^<]*)</${tag}>`, 'u').exec(xml)?.[1]
const STATES: Record<string, MachineState> = { pending: 'starting', running: 'on', stopping: 'stopping', stopped: 'off' }

export function awsPower(place: { region: string; instanceId: string; keyId: string; secret: string; /** Tests only. */ endpoint?: string }): Power {
  const host = `ec2.${place.region}.amazonaws.com${place.region.startsWith('cn-') ? '.cn' : ''}`
  const target: Target = { name: 'AWS', url: place.endpoint ?? `https://${host}`, secrets: [place.secret] }

  async function ask(action: string, idField = 'InstanceId.1'): Promise<string> {
    const body = new URLSearchParams({ Action: action, Version: '2016-11-15', [idField]: place.instanceId }).toString()
    const a = await send(target, 'POST', '/', { headers: signed({ host, region: place.region, service: 'ec2', body, keyId: place.keyId, secret: place.secret, at: new Date() }), body, timeoutMs: 15_000 })
    const xml = a.body.toString('utf8')
    if (a.status === 200) return xml
    const [code, why] = [pick(xml, 'Code') ?? '', pick(xml, 'Message') ?? '']
    if (code === 'AuthFailure' || code === 'SignatureDoesNotMatch' || code === 'InvalidClientTokenId') throw new Error('AWS refused the access key')
    if (code === 'UnauthorizedOperation') throw new Error(`the access key may not do ${action} on this machine`)
    if (code.startsWith('InvalidInstanceID')) throw new Error(`there is no machine ${place.instanceId} in ${place.region}`)
    // Two of the states of a machine pass by themselves; so do limits and outages.
    const text = scrub(target, `AWS answered ${code || `HTTP ${String(a.status)}`}${why ? `: ${why.slice(0, 300)}` : ''}`)
    throw a.status >= 500 || code === 'RequestLimitExceeded' || code === 'IncorrectInstanceState' ? new TransientPlaceError(text) : new Error(text)
  }

  return {
    async look() {
      const xml = await ask('DescribeInstances')
      const name = /<instanceState>[^]*?<name>([^<]*)<\/name>/u.exec(xml)?.[1] ?? ''
      const state = STATES[name]
      if (!state) throw new Error(name ? `the machine ${place.instanceId} is gone (${name})` : `there is no machine ${place.instanceId} in ${place.region}`)
      const address = pick(xml, 'ipAddress') || pick(xml, 'privateIpAddress')
      return { state, ...(address ? { address } : {}) }
    },
    start: async () => void (await ask('StartInstances')),
    stop: async () => void (await ask('StopInstances')),
  }
}
