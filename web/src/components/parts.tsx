// What the views of the page have in common.
import { useCallback, useEffect, useRef, useState } from "react"
import { cn } from "cn"

import { Problem } from "@/components/form"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { said } from "@/lib/api"

/** Asks again every few seconds while the page is looked at. `act` does something, says what went wrong, and asks again. */
export function useLive<T>(ask: () => Promise<T>, everyMs = 5_000) {
  const [found, setFound] = useState<T>()
  const [problem, setProblem] = useState("")
  const asking = useRef(ask)
  useEffect(() => {
    asking.current = ask
  })
  const load = useCallback(
    () =>
      asking.current().then(
        (next) => {
          setFound(next)
          setProblem("")
        },
        (e) => setProblem(said(e))
      ),
    []
  )
  useEffect(() => {
    void load()
    const timer = setInterval(() => {
      if (!document.hidden) void load()
    }, everyMs)
    return () => clearInterval(timer)
  }, [load, everyMs])
  const [failed, setFailed] = useState("")
  const act = async (what: () => Promise<unknown>) => {
    setFailed("")
    try {
      await what()
    } catch (e) {
      setFailed(said(e))
    }
    await load()
  }
  return { found, problem: failed || problem, load, act }
}

export function View(props: {
  title: string
  about: string
  problem?: string
  children: React.ReactNode
}) {
  return (
    <section
      aria-label={props.title}
      className="min-h-0 flex-1 overflow-auto p-4 md:p-6"
    >
      <div className="grid max-w-5xl gap-4">
        <header>
          <h2 className="text-lg font-semibold">{props.title}</h2>
          <p className="max-w-prose text-sm text-muted-foreground">
            {props.about}
          </p>
        </header>
        <Problem>{props.problem}</Problem>
        {props.children}
      </div>
    </section>
  )
}

export function Table(props: {
  heads: string[]
  empty: string
  children: React.ReactNode[]
}) {
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <table className="w-full text-left text-sm [&_td]:px-3 [&_td]:py-2 [&_th]:px-3 [&_th]:py-2">
        <thead>
          <tr className="border-b text-xs whitespace-nowrap text-muted-foreground">
            {props.heads.map((h) => (
              <th key={h} className="font-medium">
                {h || <span className="sr-only">Actions</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="[&_tr:not(:last-child)]:border-b">
          {props.children.length ? (
            props.children
          ) : (
            <tr>
              <td
                colSpan={props.heads.length}
                className="py-6 text-center text-muted-foreground"
              >
                {props.empty}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}

/** How much of a limit is used. */
export function Used({
  label,
  n,
  max,
}: {
  label: string
  n: number
  max: number
}) {
  const percent = max > 0 ? Math.min(100, Math.round((n / max) * 100)) : 0
  return (
    <div className="grid gap-1 text-sm">
      <div className="flex justify-between">
        <span>{label}</span>
        <b className="font-semibold tabular-nums">
          {n} of {max}
        </b>
      </div>
      <div
        role="img"
        aria-label={`${label}: ${n} of ${max}`}
        className="h-2 overflow-hidden rounded bg-muted"
      >
        <div
          style={{ width: `${percent}%` }}
          className={cn(
            "h-full rounded bg-primary",
            percent >= 80 && "bg-warn",
            percent >= 100 && "bg-destructive"
          )}
        />
      </div>
    </div>
  )
}

export const Actions = ({ children }: { children: React.ReactNode }) => (
  <td>
    <div className="flex justify-end">{children}</div>
  </td>
)

export function Named({ name, id }: { name: string; id: string }) {
  return (
    <td>
      <div>{name}</div>
      <div
        title={id}
        className="max-w-36 truncate font-mono text-xs text-muted-foreground"
      >
        {id}
      </div>
    </td>
  )
}

export function Mark(props: {
  good?: boolean
  bad?: boolean
  note?: string | null
  children: React.ReactNode
}) {
  return (
    <td>
      <span
        className={cn(props.good && "text-ok", props.bad && "text-destructive")}
      >
        {props.children}
      </span>
      {props.note && (
        <div className="max-w-64 text-xs text-muted-foreground">
          {props.note}
        </div>
      )}
    </td>
  )
}

interface Question {
  title: string
  about: string
  yes: string
  then: () => void
}

/** [asks before something that cannot be undone, the dialog] */
export function useConfirm(): [(q: Question) => void, React.ReactNode] {
  const [question, setQuestion] = useState<Question>()
  const close = () => setQuestion(undefined)
  return [
    setQuestion,
    <Dialog
      key="confirm"
      open={!!question}
      onOpenChange={(open) => !open && close()}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{question?.title}</DialogTitle>
          <DialogDescription>{question?.about}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={close}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              question?.then()
              close()
            }}
          >
            {question?.yes}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>,
  ]
}

export const day = (seconds: number) =>
  new Date(seconds * 1000).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  })

export function ago(seconds?: number | null) {
  if (!seconds) return "Never"
  const minutes = Math.floor((Date.now() / 1000 - seconds) / 60)
  if (minutes < 1) return "Just now"
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h ago`
  return day(seconds)
}
