// The edge of the left panel: drag it, or use the arrow keys on it. This browser remembers the width.
import { useState } from "react"
import { cn } from "cn"

const MIN = 256
const MAX = 336
const KEY = "panel-width"
const fit = (px: number) => Math.round(Math.min(MAX, Math.max(MIN, px)))

function kept(): number {
  try {
    return fit(Number(localStorage.getItem(KEY)) || MIN)
  } catch {
    return MIN
  }
}

/** The width of the panel, and what changes it. */
export function usePanelWidth() {
  const [width, setWidth] = useState(kept)
  const change = (px: number) => {
    const next = fit(px)
    setWidth(next)
    try {
      localStorage.setItem(KEY, String(next))
    } catch {
      // The width is only for this visit.
    }
  }
  return { width, change }
}

/** Put it in the panel itself, which is `relative`. */
export function PanelEdge(props: {
  width: number
  onChange: (px: number) => void
  className?: string
}) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Panel width"
      aria-valuemin={MIN}
      aria-valuemax={MAX}
      aria-valuenow={props.width}
      tabIndex={0}
      className={cn(
        "absolute inset-y-0 z-10 w-2 cursor-col-resize touch-none outline-none after:absolute after:inset-y-0 after:left-1/2 after:w-0.5 after:-translate-x-1/2 after:transition-colors hover:after:bg-ring focus-visible:after:bg-ring",
        props.className
      )}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") props.onChange(props.width - 16)
        if (e.key === "ArrowRight") props.onChange(props.width + 16)
      }}
      onPointerDown={(e) => {
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        const panel = e.currentTarget.parentElement
        if (panel && e.currentTarget.hasPointerCapture(e.pointerId))
          props.onChange(e.clientX - panel.getBoundingClientRect().left)
      }}
    />
  )
}
