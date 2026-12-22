import "@xterm/xterm/css/xterm.css"
import { FitAddon } from "@xterm/addon-fit"
import { Terminal as XTerm } from "@xterm/xterm"
import { RotateCwIcon } from "lucide-react"
import { useEffect, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import { Signal } from "../../../src/envd/gen/process/process_pb"
import { inside, said } from "@/lib/api"

/** A shell inside the sandbox. It ends when this closes. */
export function Terminal({ id, folder }: { id: string; folder: string }) {
  const host = useRef<HTMLDivElement>(null)
  const [ended, setEnded] = useState(false)
  const [round, setRound] = useState(0)

  useEffect(() => {
    const term = new XTerm({
      cursorBlink: true,
      fontFamily: '"JetBrains Mono Variable", ui-monospace, monospace',
      fontSize: 13,
      scrollback: 5000,
      theme: { background: "#101010", foreground: "#e4e4e4" },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host.current!)
    fit.fit()
    const { process } = inside(id)
    const stop = new AbortController()
    let pid: number | undefined
    const self = () => ({
      selector: { case: "pid" as const, value: pid! },
    })
    const kill = () =>
      void process
        .sendSignal({ process: self(), signal: Signal.SIGKILL })
        .catch(() => {})

    // One request at a time, so that keys arrive in the order they were typed.
    let typed = ""
    let sending = false
    const send = async () => {
      if (sending || pid === undefined) return
      sending = true
      try {
        while (typed) {
          const value = new TextEncoder().encode(typed)
          typed = ""
          await process.sendInput({
            process: self(),
            input: { input: { case: "pty", value } },
          })
        }
      } catch {
        // The shell has ended; its stream says so.
      } finally {
        sending = false
      }
    }
    term.onData((text) => {
      typed += text
      void send()
    })
    term.onResize((size) => {
      if (pid !== undefined)
        void process.update({ process: self(), pty: { size } }).catch(() => {})
    })
    const watch = new ResizeObserver(() => fit.fit())
    watch.observe(host.current!)

    const run = async () => {
      try {
        const events = process.start(
          {
            process: {
              cmd: "/bin/sh",
              args: [
                "-c",
                "command -v bash >/dev/null 2>&1 && exec bash -il; exec sh -i",
              ],
              cwd: folder,
              envs: { TERM: "xterm-256color", COLORTERM: "truecolor" },
            },
            pty: { size: { cols: term.cols, rows: term.rows } },
          },
          { signal: stop.signal }
        )
        for await (const { event } of events) {
          const e = event?.event
          if (e?.case === "start") {
            pid = e.value.pid
            // Closed before it had begun: nobody would ever end this shell.
            if (stop.signal.aborted) return kill()
            void send()
          } else if (e?.case === "data" && e.value.output.value)
            term.write(e.value.output.value)
        }
        term.write("\r\n\x1b[2mThe shell has ended.\x1b[0m")
      } catch (e) {
        if (stop.signal.aborted) return
        term.write(`\r\n\x1b[31m${said(e)}\x1b[0m`)
      }
      setEnded(true)
    }
    void run()
    term.focus()
    return () => {
      if (pid !== undefined) kill()
      stop.abort()
      watch.disconnect()
      term.dispose()
    }
  }, [id, folder, round])

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4">
      <div className="min-h-0 flex-1 overflow-hidden rounded-lg bg-[#101010] p-3">
        <div ref={host} className="h-full" />
      </div>
      {ended && (
        <Button
          size="sm"
          className="self-start"
          onClick={() => {
            setEnded(false)
            setRound((n) => n + 1)
          }}
        >
          <RotateCwIcon /> New shell
        </Button>
      )}
    </div>
  )
}
