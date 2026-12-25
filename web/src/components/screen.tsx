import {
  ExpandIcon,
  HandIcon,
  MousePointerClickIcon,
  RotateCwIcon,
} from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { cn } from "cn"

import { Problem } from "@/components/form"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { api, pictureUrl, screenSocket } from "@/lib/api"

/** The desktop ends control after 2 minutes without input; it is renewed only while the person acts. */
const RENEW_MS = 30_000
const TRIES = 30

/** The live screen of a desktop. Only watched until the person takes control. */
export function Screen({ id, name }: { id: string; name: string }) {
  const frame = useRef<HTMLDivElement>(null)
  const target = useRef<HTMLDivElement>(null)
  const rfb = useRef<import("@novnc/novnc").default | null>(null)
  const acted = useRef(0)
  const holding = useRef(false)
  const [live, setLive] = useState(false)
  const [lost, setLost] = useState(false)
  const [control, setControl] = useState(false)
  const [problem, setProblem] = useState("")
  const [attempt, setAttempt] = useState(0)

  const hold = (on: boolean) => {
    holding.current = on
    setControl(on)
    if (rfb.current) rfb.current.viewOnly = !on
    if (on) rfb.current?.focus()
  }
  const release = useCallback(() => {
    if (!holding.current) return
    hold(false)
    void api.control(id, "release").catch(() => {})
  }, [id])

  useEffect(() => {
    let over = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let close = () => {}
    const connect = async (tries: number) => {
      const { default: RFB } = await import("@novnc/novnc")
      if (over || !target.current) return
      const socket = new WebSocket(screenSocket(id))
      socket.binaryType = "arraybuffer"
      close = () => socket.close(1000)
      let failed = false
      const again = () => {
        if (over || failed) return
        failed = true
        rfb.current = null
        setLive(false)
        // A desktop takes some seconds to start its screen.
        retry(tries + 1)
      }
      // The server speaks first. noVNC takes over then, so that a desktop that is still starting is no error for it.
      socket.onclose = again
      socket.onmessage = (first) => {
        if (over || !target.current) return
        const client = new RFB(target.current, socket, { shared: true })
        client.scaleViewport = true
        client.background = "transparent"
        client.viewOnly = !holding.current
        client.addEventListener("connect", () => {
          tries = 0
          setLive(true)
        })
        client.addEventListener("disconnect", again)
        rfb.current = client
        close = () => {
          socket.close(1000)
          client.disconnect()
        }
        socket.onmessage?.(first)
      }
    }
    // Connecting starts a stopped desktop, so an open window would undo every stop. Its picture never does.
    const retry = (tries: number) => {
      if (tries > TRIES) return setLost(true)
      timer = setTimeout(async () => {
        const up = await fetch(pictureUrl(id)).then(
          (res) => res.status === 200,
          () => false
        )
        if (over) return
        if (up) void connect(tries)
        else retry(tries + 1)
      }, 1000)
    }
    void connect(0)
    return () => {
      over = true
      clearTimeout(timer)
      rfb.current = null
      close()
    }
  }, [id, attempt])

  useEffect(() => {
    if (!control) return
    const timer = setInterval(() => {
      const active = Date.now() - acted.current < RENEW_MS * 2
      const ask = active ? api.control(id, "take") : api.holder(id)
      void ask.then(
        ({ holder }) => {
          if (holding.current && holder !== "person") {
            hold(false)
            setProblem("Control ended after 2 minutes without input.")
          }
        },
        () => {}
      )
    }, RENEW_MS)
    return () => clearInterval(timer)
  }, [control, id])
  useEffect(() => release, [release])

  const take = async () => {
    setProblem("")
    try {
      await api.control(id, "take")
      acted.current = Date.now()
      hold(true)
    } catch {
      setProblem(
        "Control could not be taken. The desktop may still be starting."
      )
    }
  }
  const act = () => {
    acted.current = Date.now()
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        {control ? (
          <Button size="sm" variant="outline" onClick={release}>
            <HandIcon /> Give control back
          </Button>
        ) : (
          <Button size="sm" disabled={!live} onClick={() => void take()}>
            <MousePointerClickIcon /> Take control
          </Button>
        )}
        <Button
          title="Full screen"
          aria-label="Full screen"
          size="icon-sm"
          variant="ghost"
          disabled={!live}
          onClick={() => void frame.current?.requestFullscreen()}
        >
          <ExpandIcon />
        </Button>
        <p className="text-sm text-muted-foreground" role="status">
          {control
            ? "You are in control. The agent waits."
            : live
              ? "You are watching."
              : ""}
        </p>
        <Problem>{problem}</Problem>
      </div>
      <div
        ref={frame}
        role="group"
        aria-label={`Screen of ${name}`}
        onKeyDownCapture={act}
        onMouseDownCapture={act}
        onWheelCapture={act}
        onPaste={(e) => {
          if (control)
            rfb.current?.clipboardPasteFrom(e.clipboardData.getData("text"))
        }}
        className={cn(
          "relative min-h-0 flex-1 overflow-hidden rounded-lg bg-black",
          control && "ring-3 ring-strong"
        )}
      >
        <div ref={target} className="absolute inset-0" />
        {!live && (
          <div className="absolute inset-0 grid place-content-center justify-items-center gap-3 text-sm text-white">
            {lost ? (
              <>
                The screen does not answer.
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setLost(false)
                    setAttempt((n) => n + 1)
                  }}
                >
                  <RotateCwIcon /> Try again
                </Button>
              </>
            ) : (
              <>
                <Spinner /> Connecting to the screen…
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
