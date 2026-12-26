import {
  AppWindowIcon,
  ArrowLeftIcon,
  ExpandIcon,
  HandIcon,
} from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"

import { Hands } from "@/components/hands"
import { Problem } from "@/components/form"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { controlSocket, type SharedWindow, windowSocket } from "@/lib/api"
import {
  type Control,
  type ControlState,
  takeControl,
  type Why,
} from "@/lib/control"

type Now = "connecting" | "live" | "minimized" | "closed" | "unable" | "none"
const AGAIN_MS = 1_500
/** One byte that says if it is a whole picture, and the time. */
const HEAD_BYTES = 9

interface Told {
  type: "video" | "state"
  codec: string
  width: number
  height: number
  state: "waiting" | "minimized" | "closed" | "none"
}

/** Draws the video of one shared window on `canvas`, and says how it goes. Returns how to end it. */
function watch(
  url: string,
  canvas: HTMLCanvasElement,
  say: (now: Now) => void
) {
  let over = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let socket: WebSocket
  let decoder: VideoDecoder | undefined
  let last: Told | undefined
  let whole = false
  const pen = canvas.getContext("2d")!

  const stopDecoder = () => {
    if (decoder && decoder.state !== "closed") decoder.close()
    decoder = undefined
    whole = false
  }
  const setUp = (video: Told) => {
    stopDecoder()
    last = video
    let drawn = false
    const mine = new VideoDecoder({
      output: (frame) => {
        if (over || decoder !== mine) return frame.close()
        if (
          canvas.width !== frame.displayWidth ||
          canvas.height !== frame.displayHeight
        ) {
          canvas.width = frame.displayWidth
          canvas.height = frame.displayHeight
        }
        pen.drawImage(frame, 0, 0)
        frame.close()
        drawn = true
        say("live")
      },
      // A picture that cannot be read: go on at the next whole one. When not even one could, this browser has no such video.
      error: () => {
        if (over || decoder !== mine || !last) return
        if (drawn) return setUp(last)
        stopDecoder()
        say("unable")
      },
    })
    decoder = mine
    mine.configure({ codec: video.codec, optimizeForLatency: true })
  }
  const connect = () => {
    socket = new WebSocket(url)
    socket.binaryType = "arraybuffer"
    socket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (typeof data === "string") {
        const told = JSON.parse(data) as Told
        if (told.type === "video") return setUp(told)
        stopDecoder()
        if (told.state === "closed") {
          over = true
          socket.close()
        }
        return say(told.state === "waiting" ? "connecting" : told.state)
      }
      if (!decoder) return
      const head = new DataView(data, 0, HEAD_BYTES)
      if (head.getUint8(0) === 1) whole = true
      if (!whole) return
      decoder.decode(
        new EncodedVideoChunk({
          type: head.getUint8(0) === 1 ? "key" : "delta",
          timestamp: head.getFloat64(1),
          data: new Uint8Array(data, HEAD_BYTES),
        })
      )
    }
    socket.onclose = () => {
      stopDecoder()
      if (over) return
      say("connecting")
      timer = setTimeout(connect, AGAIN_MS)
    }
  }
  connect()
  return () => {
    over = true
    clearTimeout(timer)
    stopDecoder()
    socket.close()
  }
}

const TURN_ON =
  "First turn on “May be controlled from the page” in Agentry Link on that computer."
const ENDED: Record<Why, string> = {
  off: TURN_ON,
  busy: "Control is taken, or was refused a moment ago. Try again in a minute.",
  refused: "Control was not allowed on that computer.",
  closed: "Control ended: the window is not shared any more.",
  minimized: "Control ended: the window is minimized.",
  idle: "Control ended after 2 minutes without use.",
  locked: "Control ended: that computer is locked.",
  stopped: "Control was stopped on that computer.",
  back: "",
  lost: "The connection was lost. Take control again.",
}

/** One window of a person's own computer, live. */
export function WindowLive(props: {
  computer: string
  window: SharedWindow
  /** Undefined when the app there is too old for it. */
  control: boolean | undefined
  /** Take control at once: the person had it in the window this one belongs to. */
  take: boolean
  dialogs: SharedWindow[]
  opener: SharedWindow | undefined
  onOpen: (window: SharedWindow, take: boolean) => void
  onBack: () => void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const frame = useRef<HTMLDivElement>(null)
  const [now, setNow] = useState<Now>("connecting")
  const able = "VideoDecoder" in window
  const { computer, window: shown } = props
  useEffect(() => {
    if (!able || !canvas.current) return
    return watch(windowSocket(computer, shown.id), canvas.current, setNow)
  }, [able, computer, shown.id])

  const [hands, setHands] = useState<Control>()
  const [state, setState] = useState<ControlState>()
  const [problem, setProblem] = useState("")
  /** Was in control until its window closed. */
  const had = useRef(false)
  const take = useCallback(() => {
    setProblem("")
    const made: Control = takeControl(
      controlSocket(computer, shown.id),
      shown.id,
      (next) => {
        setState(next.is === "over" ? undefined : next)
        if (next.is === "on") had.current = true
        if (next.is !== "over") return
        setHands(undefined)
        setProblem(ENDED[next.why])
        if (next.why !== "closed" && next.why !== "lost") had.current = false
      }
    )
    setHands(made)
  }, [computer, shown.id])
  useEffect(() => () => hands?.end(), [hands])
  const begin = useRef(props.take)
  useEffect(() => {
    if (!begin.current || now !== "live") return
    begin.current = false
    take()
  }, [now, take])
  const giveBack = () => {
    had.current = false
    hands?.send({ k: "back" })
  }
  // A dialog that is done leads back to its window.
  const { opener, onOpen } = props
  useEffect(() => {
    if (now === "closed" && opener) onOpen(opener, had.current)
  }, [now, opener, onOpen])

  return (
    <section
      aria-label={shown.title}
      className="flex h-full min-h-0 flex-1 flex-col gap-3 p-4"
    >
      <header className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" onClick={props.onBack}>
          <ArrowLeftIcon /> Computers
        </Button>
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">
          {shown.title}
        </h2>
        <p role="status" className="text-sm text-muted-foreground">
          {state?.is === "on"
            ? state.waiting
              ? "Somebody uses that computer. Wait a moment."
              : "You have control. Hold Esc to give it back."
            : now === "live"
              ? "You are watching."
              : ""}
        </p>
        {props.dialogs.map((d) => (
          <Button
            key={d.id}
            size="sm"
            variant="outline"
            onClick={() => onOpen(d, hands !== undefined)}
          >
            <AppWindowIcon /> {d.title || "Dialog"}
          </Button>
        ))}
        {props.control !== undefined && (
          <Button
            size="sm"
            variant={state?.is === "on" ? "default" : "outline"}
            disabled={now !== "live" && !hands}
            onClick={() => {
              if (state?.is === "on") giveBack()
              else if (hands) {
                hands.end()
                setHands(undefined)
                setState(undefined)
              } else if (!props.control) setProblem(TURN_ON)
              else if (!window.isSecureContext)
                setProblem(
                  "Control works only on an https address, or on the computer of the service itself."
                )
              else take()
            }}
          >
            <HandIcon />
            {state?.is === "on"
              ? "Give back"
              : hands
                ? "Cancel"
                : "Take control"}
          </Button>
        )}
        <Button
          title="Full screen"
          aria-label="Full screen"
          size="icon-sm"
          variant="ghost"
          disabled={now !== "live"}
          onClick={() => void frame.current?.requestFullscreen()}
        >
          <ExpandIcon />
        </Button>
      </header>
      <Problem>{problem}</Problem>
      <div
        ref={frame}
        className="relative min-h-0 flex-1 overflow-hidden rounded-lg bg-black"
      >
        <canvas
          ref={canvas}
          role="img"
          aria-label={`${shown.title}, live`}
          className="absolute inset-0 size-full object-contain"
        />
        {state?.is === "on" && hands && now === "live" && (
          <Hands control={hands} canvas={canvas} onBack={giveBack} />
        )}
        {state?.is === "asking" && (
          <div
            role="status"
            className="absolute inset-0 grid place-content-center justify-items-center gap-3 bg-black/70 p-4 text-center text-sm text-white"
          >
            {state.number ? (
              <>
                Allow this on that computer, if it shows the same number:
                <strong className="font-mono text-4xl tracking-widest">
                  {state.number}
                </strong>
              </>
            ) : (
              <Spinner />
            )}
          </div>
        )}
        {(now !== "live" || !able) && (
          <div className="absolute inset-0 grid place-content-center justify-items-center gap-3 bg-black/70 p-4 text-center text-sm text-white">
            {!able ? (
              "This browser shows video only on an https address, or on the computer of the service itself."
            ) : now === "unable" ? (
              "This browser cannot show this video. Try Chrome or Edge."
            ) : now === "none" ? (
              "No live picture of this window. On Linux, GNOME asks first on that computer. Agents can still use the window."
            ) : now === "minimized" ? (
              "This window is minimized. Open it on that computer to see it."
            ) : now === "closed" ? (
              "This window is not shared any more."
            ) : (
              <>
                <Spinner /> Connecting to the window…
              </>
            )}
          </div>
        )}
      </div>
    </section>
  )
}
