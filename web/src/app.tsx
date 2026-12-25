import {
  BoxIcon,
  CameraIcon,
  GlobeIcon,
  LaptopIcon,
  LogOutIcon,
  MonitorIcon,
  PinIcon,
  PlayIcon,
  PlusIcon,
  RotateCwIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react"
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react"
import { cn } from "cn"

import { Commands } from "@/components/commands"
import { Files } from "@/components/files"
import { Field, Problem, Quiet } from "@/components/form"
import { NetworkSites } from "@/components/network-log"
import { NewSandboxForm } from "@/components/new-sandbox"
import { OneScreen } from "@/components/one-screen"
import { ago } from "@/components/parts"
import { Screen } from "@/components/screen"
import { RunsInLabel, WALLS } from "@/components/runs-in"
import { State } from "@/components/state"
import { ThemeButton } from "@/components/theme-button"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { PanelEdge, usePanelWidth } from "@/components/panel-edge"
import {
  api,
  isDesktop,
  type NewSandbox,
  type Sandbox,
  said,
  type Session,
  SIGNED_OUT,
} from "@/lib/api"
import { viewsOf } from "@/views"

const Terminal = lazy(() =>
  import("@/components/terminal").then((m) => ({ default: m.Terminal }))
)
const HERE = "this-computer"
const EVERY_MS = 2_000

const STAGES: Record<string, string> = {
  starting_machine: "Turning on the machine, which takes some minutes",
  pulling_image: "Downloading the image",
  making_disk: "Making the disk for this image, only the first time",
  starting: "Starting",
  preparing: "Preparing",
  installing_packages: "Installing packages",
  copying_runtime: "Copying the helper",
  writing_files: "Writing files",
  running_setup: "Running the setup commands",
  finishing: "Nearly done",
}
const kindIcon = (s: Sandbox) =>
  s.place === HERE ? LaptopIcon : isDesktop(s) ? MonitorIcon : BoxIcon

function SignIn({ onDone }: { onDone: (who: Session) => void }) {
  const [key, setKey] = useState("")
  const [problem, setProblem] = useState("")
  return (
    <main className="grid min-h-svh place-content-center p-4">
      <form
        className="grid w-88 max-w-full gap-4 rounded-xl border bg-card p-6"
        onSubmit={(e) => {
          e.preventDefault()
          api.signIn(key).then(onDone, (e) => setProblem(said(e)))
        }}
      >
        <h1 className="text-lg font-semibold">Agentry Sandbox</h1>
        <Field
          label="Key"
          note="Your admin key, or an access key."
          how={[
            "Started with pnpm standalone? In the same folder run: pnpm show-token",
            "Started with Docker? In the folder docker run: sh token.sh",
            "Copy the last line it prints, and paste it here.",
            "Does somebody else run it? Ask them for an access key. They make one under Access keys.",
          ]}
        >
          {(id) => (
            <Input
              id={id}
              type="password"
              required
              autoFocus
              autoComplete="current-password"
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
          )}
        </Field>
        <Problem>{problem}</Problem>
        <Button type="submit">Sign in</Button>
      </form>
    </main>
  )
}

function Detail(props: {
  sandbox: Sandbox
  onChanged: () => void
  onDelete: () => void
}) {
  const s = props.sandbox
  const tabs = [
    ...(isDesktop(s) ? ["Screen"] : []),
    s.place === HERE ? "Commands" : "Terminal",
    "Files",
  ]
  const [tab, setTab] = useState(tabs[0])
  const [doing, setDoing] = useState("")
  const [problem, setProblem] = useState("")
  const [done, setDone] = useState("")
  const [log, setLog] = useState(false)
  const act = (what: string, fn: () => Promise<unknown>) => {
    setDoing(what)
    setProblem("")
    setDone("")
    fn()
      .catch((e) => setProblem(said(e)))
      .finally(() => {
        setDoing("")
        props.onChanged()
      })
  }
  const lost = s.unreachable
  const running = s.state === "running" && !doing && !lost
  return (
    <section aria-label={s.name} className="flex min-w-0 flex-1 flex-col">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-3">
        <h2 className="min-w-0 truncate text-lg font-semibold">{s.name}</h2>
        <State of={s} />
        <Problem>{problem}</Problem>
        <p role="status" className="text-sm text-muted-foreground">
          {done}
        </p>
        <div className="ml-auto flex gap-2">
          <Button
            title="Network log"
            aria-label="Network log"
            size="icon-sm"
            variant="ghost"
            onClick={() => setLog(true)}
          >
            <GlobeIcon />
          </Button>
          {!lost && s.state !== "provisioning" && s.state !== "deleting" && (
            <Button
              aria-label={`Keep running: ${s.keep_running ? "on" : "off"}`}
              size="icon-sm"
              variant="ghost"
              className={cn(
                s.keep_running && "text-primary [&_svg]:fill-current"
              )}
              disabled={!!doing}
              title={
                s.keep_running
                  ? "It stays on while nobody uses it. Press to let it rest again."
                  : "It rests when nobody uses it. Press to keep it on; it then uses memory all the time."
              }
              onClick={() => {
                setProblem("")
                setDone("")
                api
                  .keepRunning(s.id, !s.keep_running)
                  .catch((e) => setProblem(said(e)))
                  .finally(props.onChanged)
              }}
            >
              <PinIcon />
            </Button>
          )}
          {!lost && s.state === "running" && (
            <Button
              aria-label="Snapshot"
              size="icon-sm"
              variant="ghost"
              disabled={!!doing}
              title="Snapshot: saves a copy of its files"
              onClick={() => {
                setProblem("")
                setDone("")
                api.saveSnapshot(s.id).then(
                  () => setDone("Being saved. See Snapshots."),
                  (e) => setProblem(said(e))
                )
              }}
            >
              <CameraIcon />
            </Button>
          )}
          {lost ? null : s.state === "running" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!!doing}
              onClick={() => act("Stopping…", () => api.stop(s.id))}
            >
              <SquareIcon /> {doing || "Stop"}
            </Button>
          ) : (
            s.state !== "provisioning" &&
            s.state !== "deleting" && (
              <Button
                size="sm"
                disabled={!!doing}
                onClick={() => act("Starting…", () => api.start(s.id))}
              >
                <PlayIcon /> {doing || "Start"}
              </Button>
            )
          )}
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`Delete ${s.name}`}
            disabled={!!doing || s.state === "provisioning"}
            onClick={props.onDelete}
          >
            <Trash2Icon />
          </Button>
        </div>
        {s.runs_in && (
          <p
            className={cn(
              "flex w-full flex-wrap items-center gap-x-2 text-xs text-muted-foreground",
              s.runs_in === "host" && "text-warn"
            )}
          >
            <RunsInLabel of={s.runs_in} />
            {WALLS[s.runs_in].fact}
          </p>
        )}
      </header>
      <Dialog open={log} onOpenChange={setLog}>
        {log && <NetworkSites name={s.name} ask={() => api.sites(s.id)} />}
      </Dialog>
      {lost ? (
        <div className="grid max-w-prose justify-items-start gap-3 p-4 text-sm">
          <p className="font-medium">
            {lost.place} does not answer, so this sandbox cannot be opened now.
          </p>
          <p className="text-muted-foreground">
            {lost.last_seen_at
              ? `It last answered ${ago(lost.last_seen_at).replace("Just", "just")}. `
              : ""}
            Is that computer on, and connected? Nothing in the sandbox is
            deleted.
          </p>
          <p className="text-xs text-muted-foreground">{lost.reason}</p>
          <Button
            size="sm"
            disabled={!!doing}
            onClick={() => act("Asking…", () => api.check(s.id))}
          >
            <RotateCwIcon /> {doing || "Try again"}
          </Button>
        </div>
      ) : running ? (
        <>
          <div
            role="tablist"
            aria-label="View"
            className="flex gap-1 px-4 pt-3"
          >
            {tabs.map((t) => (
              <Button
                key={t}
                role="tab"
                aria-selected={t === tab}
                size="sm"
                variant="ghost"
                className={cn(t === tab && "bg-accent hover:bg-accent")}
                onClick={() => setTab(t)}
              >
                {t}
              </Button>
            ))}
          </div>
          <div role="tabpanel" aria-label={tab} className="min-h-0 flex-1">
            {tab === "Screen" && <Screen id={s.id} name={s.name} />}
            {tab === "Commands" && (
              <Commands id={s.id} folder={s.workspace_path} />
            )}
            {tab === "Terminal" && (
              <Suspense fallback={<Quiet>Opening…</Quiet>}>
                <Terminal id={s.id} folder={s.workspace_path} />
              </Suspense>
            )}
            {tab === "Files" && <Files id={s.id} root={s.workspace_path} />}
          </div>
        </>
      ) : (
        <div className="p-4 text-sm" role="status">
          {s.state === "provisioning" ? (
            <>
              {STAGES[s.progress?.stage ?? "starting"]}
              {s.progress?.steps
                ? ` (${s.progress.step} of ${s.progress.steps})`
                : ""}
              …
            </>
          ) : s.state === "failed" ? (
            <Problem>{s.error}</Problem>
          ) : (
            <p className="text-muted-foreground">
              {doing || "It is stopped. Its files are kept."}
            </p>
          )}
        </div>
      )}
    </section>
  )
}

/** The view the address names (`/#/places`); "" for the sandboxes. */
const named = () => /^#\/([\w-]+)$/.exec(location.hash)?.[1] ?? ""
const go = (view: string) => {
  location.hash = view ? `/${view}` : "/"
}

const row = (on: boolean) =>
  cn(
    "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm outline-none hover:bg-sidebar-accent/60 focus-visible:ring-3 focus-visible:ring-ring/50",
    on && "bg-sidebar-accent"
  )

function Home({ who, onLeave }: { who: Session; onLeave: () => void }) {
  const views = viewsOf(who)
  const [asked, setAsked] = useState(named)
  useEffect(() => {
    const read = () => setAsked(named())
    window.addEventListener("hashchange", read)
    return () => window.removeEventListener("hashchange", read)
  }, [])
  const has = who.owner !== null && who.may?.sandboxes !== false
  // Somebody without sandboxes of their own starts at the first view.
  const view = views.find((v) => v.id === asked) ?? (has ? undefined : views[0])

  const [all, setAll] = useState<Sandbox[]>()
  const [chosen, setChosen] = useState<string>()
  const [making, setMaking] = useState(false)
  const [removing, setRemoving] = useState<Sandbox>()
  const [problem, setProblem] = useState("")
  const [offline, setOffline] = useState("")
  const known = useRef(new Set<string>())

  const load = useCallback(async () => {
    try {
      const found = await api.list()
      setAll(found)
      setOffline("")
      return found
    } catch (e) {
      setOffline(said(e))
    }
  }, [])
  useEffect(() => {
    if (!has) return
    let timer: ReturnType<typeof setTimeout>
    let over = false
    const next = async () => {
      if (!document.hidden) await load()
      if (!over) timer = setTimeout(next, EVERY_MS)
    }
    void next()
    return () => {
      over = true
      clearTimeout(timer)
    }
  }, [load, has])

  const create = async (body: NewSandbox) => {
    setMaking(false)
    go("")
    setProblem("")
    known.current = new Set(all?.map((s) => s.id))
    const made = api.create(body)
    // The answer comes when it is ready; it is in the list at once.
    setTimeout(async () => {
      const fresh = (await load())?.find((s) => !known.current.has(s.id))
      if (fresh) setChosen(fresh.id)
    }, 300)
    try {
      setChosen((await made).id)
    } catch (e) {
      setProblem(`${body.name} could not be made: ${said(e)}`)
    }
    void load()
  }
  const current = all?.find((s) => s.id === chosen) ?? all?.[0]
  const panel = usePanelWidth()

  return (
    <div className="flex h-svh max-md:flex-col">
      <aside
        style={{ "--panel": `${panel.width}px` } as React.CSSProperties}
        className="relative flex w-(--panel) shrink-0 flex-col gap-3 border-r bg-sidebar p-3 max-md:w-full max-md:border-r-0 max-md:border-b"
      >
        <h1 className="px-1 text-base font-semibold">Agentry Sandbox</h1>
        {has && (
          <Button onClick={() => setMaking(true)}>
            <PlusIcon /> New sandbox
          </Button>
        )}
        <div className="grid min-h-0 flex-1 content-start gap-4 overflow-auto max-md:max-h-48">
          {has && (
            <nav aria-label="Sandboxes">
              {all?.map((s) => {
                const Icon = kindIcon(s)
                const on = !view && s.id === current?.id
                return (
                  <button
                    key={s.id}
                    aria-current={on}
                    onClick={() => {
                      setChosen(s.id)
                      go("")
                    }}
                    className={row(on)}
                  >
                    <Icon className="size-4 shrink-0 text-muted-foreground" />
                    <span className="grid min-w-0 flex-1">
                      <span className="truncate">{s.name}</span>
                      <RunsInLabel of={s.runs_in} plain />
                    </span>
                    <State of={s} />
                  </button>
                )
              })}
            </nav>
          )}
          {[
            { title: "Yours", list: views.filter((v) => v.own) },
            { title: "Admin", list: views.filter((v) => !v.own) },
          ].map(
            ({ title, list }) =>
              list.length > 0 && (
                <nav key={title} aria-label={title}>
                  <h2 className="px-2 pb-1 text-xs font-medium text-muted-foreground">
                    {title}
                  </h2>
                  {list.map((v) => (
                    <a
                      key={v.id}
                      href={`#/${v.id}`}
                      aria-current={v === view ? "page" : undefined}
                      className={row(v === view)}
                    >
                      <v.icon className="size-4 shrink-0 text-muted-foreground" />
                      {v.name}
                    </a>
                  ))}
                </nav>
              )
          )}
        </div>
        <Problem>{offline}</Problem>
        <div className="flex flex-wrap items-center gap-1 text-sm">
          <ThemeButton />
          <Button
            aria-label="Sign out"
            size="icon-sm"
            variant="ghost"
            title={`Sign out (signed in as ${who.owner ?? who.role})`}
            onClick={() => void api.signOut().finally(onLeave)}
          >
            <LogOutIcon />
          </Button>
        </div>
        <PanelEdge
          width={panel.width}
          onChange={panel.change}
          className="-right-1 max-md:hidden"
        />
      </aside>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-board">
        {problem && (
          <div className="flex items-start gap-2 bg-bad-wash px-4 py-2">
            <Problem>{problem}</Problem>
            <Button
              size="icon-xs"
              variant="ghost"
              className="ml-auto"
              aria-label="Close"
              onClick={() => setProblem("")}
            >
              <XIcon />
            </Button>
          </div>
        )}
        {view ? (
          view.show(who, {
            all,
            onOpen: (id) => {
              setChosen(id)
              go("")
            },
          })
        ) : current ? (
          <Detail
            key={current.id}
            sandbox={current}
            onChanged={() => void load()}
            onDelete={() => setRemoving(current)}
          />
        ) : (
          all && (
            <div className="m-auto grid max-w-sm justify-items-center gap-3 p-6 text-center">
              <p className="text-lg font-semibold">No sandboxes yet</p>
              <p className="text-sm text-muted-foreground">
                A sandbox is a computer of its own for an agent: it can run
                commands there without touching yours.
              </p>
              <Button onClick={() => setMaking(true)}>
                <PlusIcon /> New sandbox
              </Button>
            </div>
          )
        )}
      </main>
      <Dialog open={making} onOpenChange={setMaking}>
        {/* Only while it is open: each new one starts with the usual choices. */}
        {making && (
          <NewSandboxForm
            names={all?.map((s) => s.name) ?? []}
            onCreate={(body) => void create(body)}
          />
        )}
      </Dialog>
      <Dialog
        open={!!removing}
        onOpenChange={(open) => !open && setRemoving(undefined)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {removing?.name}?</DialogTitle>
            <DialogDescription>
              Its files are deleted too
              {removing?.place === HERE
                ? ", except in a folder that you chose yourself"
                : ""}
              . This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRemoving(undefined)}>
              Keep it
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                const { id, name } = removing!
                setRemoving(undefined)
                api
                  .remove(id)
                  .catch((e) =>
                    setProblem(`${name} could not be deleted: ${said(e)}`)
                  )
                  .finally(() => void load())
              }}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** The key in the address (`/#key=…`), once; it is taken out before anything else happens. */
const given = new URLSearchParams(location.hash.slice(1)).get("key")
if (given) history.replaceState(null, "", location.pathname)
const first = given
  ? api.signIn(given).catch(() => api.session())
  : api.session()

/** The desktop the address names (`/#/screen/sbx_…`): then the page is only its screen. */
const screenOf = () => /^#\/screen\/([\w-]+)$/.exec(location.hash)?.[1]

export function App() {
  const [who, setWho] = useState<Session | null>()
  const [screen, setScreen] = useState(screenOf)
  useEffect(() => {
    const read = () => setScreen(screenOf())
    window.addEventListener("hashchange", read)
    return () => window.removeEventListener("hashchange", read)
  }, [])
  const leave = useCallback(() => setWho(null), [])
  useEffect(() => {
    first.then(setWho, leave)
    const again = () => void api.session().catch(leave)
    window.addEventListener(SIGNED_OUT, again)
    return () => window.removeEventListener(SIGNED_OUT, again)
  }, [leave])
  if (who === undefined) return null
  if (who === null) return <SignIn onDone={setWho} />
  if (screen) return <OneScreen key={screen} id={screen} />
  return <Home who={who} onLeave={leave} />
}
