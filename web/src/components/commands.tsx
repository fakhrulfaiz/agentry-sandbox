import { PlayIcon, SquareIcon } from "lucide-react"
import { useEffect, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Signal } from "../../../src/envd/gen/process/process_pb"
import { inside, said } from "@/lib/api"

interface Ran {
  command: string
  output: string
  code?: number
  problem?: string
}
const KEPT = 200_000

/** One command after the other, where there is no terminal. */
export function Commands({ id, folder }: { id: string; folder: string }) {
  const [ran, setRan] = useState<Ran[]>([])
  const [command, setCommand] = useState("")
  const [pid, setPid] = useState<number>()
  const [busy, setBusy] = useState(false)
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" })
  }, [ran])

  const run = async () => {
    const text = command.trim()
    if (!text || busy) return
    setCommand("")
    setBusy(true)
    setRan((all) => [...all, { command: text, output: "" }])
    const last = (change: (r: Ran) => Partial<Ran>) =>
      setRan((all) =>
        all.map((r, i) => (i === all.length - 1 ? { ...r, ...change(r) } : r))
      )
    const decode = { stdout: new TextDecoder(), stderr: new TextDecoder() }
    try {
      for await (const { event } of inside(id).process.start({
        process: { cmd: "/bin/sh", args: ["-c", text], cwd: folder },
        stdin: false,
      })) {
        const e = event?.event
        if (e?.case === "start") setPid(e.value.pid)
        else if (e?.case === "data" && e.value.output.case !== "pty") {
          const { case: from, value } = e.value.output
          if (from) {
            const more = decode[from].decode(value, { stream: true })
            last((r) => ({ output: (r.output + more).slice(-KEPT) }))
          }
        } else if (e?.case === "end") last(() => ({ code: e.value.exitCode }))
      }
    } catch (e) {
      last(() => ({ problem: said(e) }))
    } finally {
      setPid(undefined)
      setBusy(false)
    }
  }
  const stop = () =>
    void inside(id)
      .process.sendSignal({
        process: { selector: { case: "pid", value: pid! } },
        signal: Signal.SIGTERM,
      })
      .catch(() => {})

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4">
      <div className="min-h-0 flex-1 overflow-auto rounded-lg border bg-card p-3 font-mono text-xs">
        {ran.length === 0 && (
          <p className="font-sans text-sm text-muted-foreground">
            Commands start in {folder}.
          </p>
        )}
        {ran.map((r, i) => (
          <div key={i} className="mb-4">
            <p className="font-semibold">$ {r.command}</p>
            <pre className="whitespace-pre-wrap">{r.output}</pre>
            {(r.problem || (r.code !== undefined && r.code !== 0)) && (
              <p className="text-destructive">
                {r.problem ??
                  (r.code === -1 ? "Stopped" : `Ended with code ${r.code}`)}
              </p>
            )}
          </div>
        ))}
        <div ref={end} />
      </div>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void run()
        }}
      >
        <Input
          aria-label="Command"
          className="font-mono"
          placeholder="Command"
          autoFocus
          value={command}
          onChange={(e) => setCommand(e.target.value)}
        />
        {busy ? (
          <Button
            type="button"
            variant="outline"
            disabled={!pid}
            onClick={stop}
          >
            <SquareIcon /> Stop
          </Button>
        ) : (
          <Button type="submit" disabled={!command.trim()}>
            <PlayIcon /> Run
          </Button>
        )}
      </form>
    </div>
  )
}
