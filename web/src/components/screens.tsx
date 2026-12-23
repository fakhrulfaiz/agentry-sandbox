import { useEffect, useState } from "react"

import { View } from "@/components/parts"
import { RunsInLabel } from "@/components/runs-in"
import { State } from "@/components/state"
import { isDesktop, pictureUrl, type Sandbox } from "@/lib/api"

const EVERY_MS = 10_000

/** The screen as it is now, again every few seconds while the page is looked at. The last picture stays until there is a newer one. */
function Picture({ sandbox: s }: { sandbox: Sandbox }) {
  const awake = s.state === "running" && !s.asleep && !s.unreachable
  const [src, setSrc] = useState("")
  const [tried, setTried] = useState(false)
  useEffect(() => {
    if (!awake) return
    let over = false
    let timer: ReturnType<typeof setTimeout>
    const look = () => {
      const again = () => {
        if (over) return
        setTried(true)
        timer = setTimeout(look, EVERY_MS)
      }
      if (document.hidden) return again()
      const next = new Image()
      next.onload = () => {
        if (!over) setSrc(next.src)
        again()
      }
      next.onerror = again
      next.src = pictureUrl(s.id)
    }
    look()
    return () => {
      over = true
      clearTimeout(timer)
    }
  }, [s.id, awake])
  // A stopped desktop has no screen; one that is asleep still shows what it showed.
  const old = s.state !== "running" || !!s.unreachable
  if (src && !old)
    return <img src={src} alt="" className="aspect-8/5 w-full object-contain" />
  return (
    <span className="grid aspect-8/5 w-full place-content-center px-4 text-center text-sm text-white">
      {s.unreachable
        ? `${s.unreachable.place} does not answer`
        : s.state !== "running"
          ? "Off"
          : s.asleep
            ? "Asleep. Open it to wake it."
            : tried
              ? "No picture yet"
              : "Looking…"}
    </span>
  )
}

/** Every desktop of the person, at once. */
export function Screens(props: {
  all: Sandbox[] | undefined
  onOpen: (id: string) => void
}) {
  const desktops = props.all?.filter(isDesktop)
  return (
    <View
      title="Screens"
      about="What is on your desktops, new every 10 seconds. Open one to see it live. Looking here does not keep them awake."
    >
      {desktops && !desktops.length && (
        <p className="text-sm text-muted-foreground">
          You have no desktops. Make a new sandbox and choose the desktop.
        </p>
      )}
      <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {desktops?.map((s) => (
          <li key={s.id}>
            <button
              onClick={() => props.onOpen(s.id)}
              className="grid w-full overflow-hidden rounded-xl border bg-card text-left outline-none hover:border-strong focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <span className="block bg-black">
                <Picture sandbox={s} />
              </span>
              <span className="flex items-center gap-2 px-3 py-2 text-sm font-medium">
                <span className="min-w-0 flex-1 truncate">{s.name}</span>
                <RunsInLabel of={s.runs_in} />
                <State of={s} />
              </span>
            </button>
          </li>
        ))}
      </ul>
    </View>
  )
}
