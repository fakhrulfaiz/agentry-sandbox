import { PlayIcon } from "lucide-react"
import { useEffect, useState } from "react"

import { Problem } from "@/components/form"
import { Screen } from "@/components/screen"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { api, ApiError, isDesktop, type Sandbox, said } from "@/lib/api"

const EVERY_MS = 3_000

/** A page with nothing but the screen of one desktop. Agents give people its address (`/#/screen/<id>`). */
export function OneScreen({ id }: { id: string }) {
  const [found, setFound] = useState<Sandbox>()
  const [gone, setGone] = useState(false)
  const [starting, setStarting] = useState(false)
  const [problem, setProblem] = useState("")

  useEffect(() => {
    let over = false
    let timer: ReturnType<typeof setTimeout>
    const next = async () => {
      if (!document.hidden)
        try {
          const s = await api.get(id)
          if (over) return
          setFound(s)
          setGone(false)
          setProblem("")
        } catch (e) {
          if (over) return
          if (e instanceof ApiError && e.status === 404) setGone(true)
          else setProblem(said(e))
        }
      if (!over) timer = setTimeout(next, EVERY_MS)
    }
    void next()
    return () => {
      over = true
      clearTimeout(timer)
    }
  }, [id])

  const name = found?.name
  useEffect(() => {
    if (!name) return
    const before = document.title
    document.title = name
    return () => {
      document.title = before
    }
  }, [name])

  const start = async () => {
    setStarting(true)
    try {
      setFound(await api.start(id))
      setProblem("")
    } catch (e) {
      setProblem(said(e))
    }
    setStarting(false)
  }

  if (gone || (found && !isDesktop(found)))
    return (
      <Middle>
        {gone
          ? "This desktop does not exist, or it is not yours."
          : `${found?.name} has no screen.`}
        <Button
          size="sm"
          variant="outline"
          onClick={() => (location.hash = "/")}
        >
          Open your sandboxes
        </Button>
      </Middle>
    )
  if (!found)
    return (
      <Middle>{problem ? <Problem>{problem}</Problem> : <Spinner />}</Middle>
    )
  if (found.unreachable)
    return (
      <Middle>
        {found.unreachable.place} does not answer, so this desktop cannot be
        shown now.
      </Middle>
    )
  if (found.state === "stopped" && !starting)
    return (
      <Middle>
        {found.name} is stopped. Its files are kept.
        <Button size="sm" onClick={() => void start()}>
          <PlayIcon /> Start
        </Button>
        <Problem>{problem}</Problem>
      </Middle>
    )
  if (found.state === "failed")
    return (
      <Middle>
        <Problem>{found.error}</Problem>
      </Middle>
    )
  if (found.state !== "running")
    return (
      <Middle>
        <Spinner /> {found.name} is starting…
      </Middle>
    )
  return (
    <main className="flex h-svh flex-col">
      <h1 className="truncate px-4 pt-3 text-sm font-medium">{found.name}</h1>
      <div className="min-h-0 flex-1">
        <Screen id={id} name={found.name} />
      </div>
    </main>
  )
}

const Middle = ({ children }: { children: React.ReactNode }) => (
  <main className="grid h-svh place-content-center justify-items-center gap-3 p-4 text-center text-sm">
    {children}
  </main>
)
