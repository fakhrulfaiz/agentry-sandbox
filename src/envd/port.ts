/**
 * A byte stream to a port inside a sandbox, carried by envd: a small program in there connects to the port, and its
 * input and output are the stream. For places that let nothing but envd through (hosted ones), so that the live
 * screen and port previews work there too. Needs bash in the sandbox.
 */
import { randomUUID } from 'node:crypto'
import { Duplex } from 'node:stream'
import type { EnvdClient } from './client.ts'
import { Signal } from './gen/process/process_pb.js'

const CHUNK = 64 * 1024

export async function connectThroughEnvd(envd: EnvdClient, user: string, port: number, onClose: () => void = () => {}): Promise<Duplex> {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('invalid port')
  const tag = `port-${randomUUID()}`
  const over = new AbortController()
  const headers = envd.userHeaders(user)
  const process = { selector: { case: 'tag' as const, value: tag } }
  // It ends when the port closes, or when it is told to, and takes both halves with it.
  // `ok` comes first, so that a port nobody listens on is known before anything is sent.
  const script = `exec 3<>/dev/tcp/127.0.0.1/${String(port)} || exit 7; printf ok; cat <&3 & r=$!; cat <&0 >&3 & w=$!; trap 'kill $r $w 2>/dev/null' TERM EXIT; wait $r`
  const events = envd.process.start({ process: { cmd: '/bin/bash', args: ['-c', script], envs: {} }, tag, stdin: true }, { headers, signal: over.signal })[Symbol.asyncIterator]()

  let begun = false
  const next = async (): Promise<Buffer | undefined> => {
    for (;;) {
      const { value, done } = await events.next()
      if (done) return undefined
      const e = value.event?.event
      if (e?.case === 'end') return undefined
      if (e?.case === 'data' && e.value.output.case === 'stdout') return Buffer.from(e.value.output.value)
    }
  }
  const close = () => {
    if (over.signal.aborted) return
    void envd.process.sendSignal({ process, signal: Signal.SIGTERM }, { headers }).catch(() => {}).finally(() => {
      over.abort()
      onClose()
    })
  }

  let first: Buffer | undefined
  try {
    first = await next()
  } catch (e) {
    close()
    throw e
  }
  if (!first?.subarray(0, 2).equals(Buffer.from('ok'))) {
    close()
    throw new Error(`nothing answers on port ${String(port)} in the sandbox`)
  }
  first = first.subarray(2)

  return new Duplex({
    read() {
      if (!begun && first && first.length > 0) {
        begun = true
        this.push(first)
        return
      }
      begun = true
      next().then((b) => this.push(b ?? null), () => this.destroy())
    },
    write(data: Buffer, _encoding, done) {
      void (async () => {
        for (let i = 0; i < data.length; i += CHUNK) await envd.process.sendInput({ process, input: { input: { case: 'stdin', value: new Uint8Array(data.subarray(i, i + CHUNK)) } } }, { headers })
      })().then(() => done(), (e: unknown) => done(e as Error))
    },
    final(done) {
      done()
    },
    destroy(e, done) {
      close()
      done(e)
    },
  })
}
