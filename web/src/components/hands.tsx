import { useEffect, useRef } from "react"

import { type Control, held, pressed } from "@/lib/control"

const BACK_MS = 2_000
/** About one turn of a mouse wheel. */
const TURN = 100
/** At most about 60 moves a second, also on a fast screen. */
const MOVE_MS = 15
/** The computer lets a button go when it hears nothing for 3 seconds. */
const STILL_DOWN_MS = 1_000

/** The mouse and keyboard of this page, over the live picture `canvas`, for the window that is controlled. */
export function Hands(props: {
  control: Control
  canvas: React.RefObject<HTMLCanvasElement | null>
  onBack: () => void
}) {
  const field = useRef<HTMLTextAreaElement>(null)
  const back = useRef(props.onBack)
  useEffect(() => {
    back.current = props.onBack
  })
  const { control, canvas } = props

  useEffect(() => {
    const el = field.current!
    el.focus()
    const signal = new AbortController()
    /** A place in the picture, from 0 to 1, and the size of the picture it was in. */
    const at = (e: MouseEvent) => {
      const { width: w, height: h } = canvas.current!
      const box = canvas.current!.getBoundingClientRect()
      const scale = Math.min(box.width / w, box.height / h)
      const x = (e.clientX - box.x - (box.width - w * scale) / 2) / (w * scale)
      const y = (e.clientY - box.y - (box.height - h * scale) / 2) / (h * scale)
      return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y, w, h } : undefined
    }
    const on = <K extends keyof HTMLElementEventMap>(
      name: K,
      run: (e: HTMLElementEventMap[K]) => void
    ) =>
      el.addEventListener(name, run, { signal: signal.signal, passive: false })

    // Moves may be left out when there are many; clicks and keys never are.
    let moved: PointerEvent | undefined
    let turned = { x: 0, y: 0 }
    let wheel: WheelEvent | undefined
    let frame = 0
    let sentAt = 0
    let latest: PointerEvent | undefined
    let down: ReturnType<typeof setInterval> | undefined
    const soon = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0
        if (performance.now() - sentAt < MOVE_MS) soon()
        else flush()
      })
    }
    const flush = () => {
      sentAt = performance.now()
      const place = moved && at(moved)
      if (place) control.send({ k: "move", ...place })
      moved = undefined
      const [dx, dy] = [turned.x, turned.y].map((n) =>
        Math.max(-20, Math.min(20, Math.trunc(n / TURN)))
      )
      const over = wheel && at(wheel)
      if (over && (dx || dy)) {
        turned = { x: turned.x - dx * TURN, y: turned.y - dy * TURN }
        control.send({ k: "wheel", dx, dy, m: held(wheel!), ...over })
      }
    }
    on("pointermove", (e) => {
      moved = latest = e
      soon()
    })
    on("pointerdown", (e) => {
      e.preventDefault()
      el.focus()
      const place = at(e)
      if (!place) return
      el.setPointerCapture(e.pointerId)
      moved = undefined
      latest = e
      clearInterval(down)
      down = setInterval(() => {
        moved = latest
        flush()
      }, STILL_DOWN_MS)
      control.send({ k: "down", b: e.button, m: held(e), ...place })
    })
    const up = (e: PointerEvent) => {
      clearInterval(down)
      if (frame) {
        cancelAnimationFrame(frame)
        frame = 0
        flush()
      }
      const place = at(e) ?? { x: 0, y: 0, w: 1, h: 1 }
      control.send({ k: "up", ...place })
    }
    on("pointerup", up)
    on("pointercancel", up)
    on("contextmenu", (e) => e.preventDefault())
    on("wheel", (e) => {
      e.preventDefault()
      const unit =
        e.deltaMode === 1 ? TURN / 3 : e.deltaMode === 2 ? TURN * 3 : 1
      turned = { x: turned.x + e.deltaX * unit, y: turned.y + e.deltaY * unit }
      wheel = e
      soon()
    })

    let escape: ReturnType<typeof setTimeout> | undefined
    on("keydown", (e) => {
      // An accent, or Chinese: the letters come together, when they are done.
      if (e.isComposing || e.key === "Process" || e.key === "Dead") return
      if (e.key === "Escape" && held(e).length === 0) {
        e.preventDefault()
        if (!e.repeat)
          escape = setTimeout(() => {
            escape = undefined
            back.current()
          }, BACK_MS)
        return
      }
      const event = pressed(e)
      if (!event) return
      e.preventDefault()
      control.send(event)
    })
    on("keyup", (e) => {
      if (e.key !== "Escape" || escape === undefined) return
      clearTimeout(escape)
      escape = undefined
      control.send({ k: "key", key: "Escape" })
    })
    // What the keys above did not take: composed letters, and the keyboard of a phone.
    const typed = () => {
      const text = el.value.replace(/\s*\n\s*/g, " ").slice(0, 500)
      el.value = ""
      if (text) control.send({ k: "text", text })
    }
    on("compositionend", () => setTimeout(typed, 0))
    on("input", (e) => {
      if (!(e as InputEvent).isComposing) typed()
    })
    return () => {
      signal.abort()
      clearTimeout(escape)
      clearInterval(down)
      cancelAnimationFrame(frame)
    }
  }, [control, canvas])

  return (
    <textarea
      ref={field}
      aria-label="Mouse and keyboard go to the window on that computer. Hold Escape to give them back."
      autoCapitalize="off"
      autoComplete="off"
      autoCorrect="off"
      spellCheck={false}
      className="absolute inset-0 size-full cursor-default touch-none resize-none bg-transparent text-transparent caret-transparent outline-none select-none"
    />
  )
}
