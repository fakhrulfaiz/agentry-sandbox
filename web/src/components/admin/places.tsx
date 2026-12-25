import { PencilIcon, Trash2Icon } from "lucide-react"
import { useState } from "react"

import { cn } from "cn"

import { Field, Problem } from "@/components/form"
import {
  Actions,
  Mark,
  Named,
  Table,
  useConfirm,
  useLive,
  View,
} from "@/components/parts"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  NativeSelect,
  NativeSelectOptGroup,
  NativeSelectOption,
} from "@/components/ui/native-select"
import { admin, type AdminPlace } from "@/lib/admin"
import { said } from "@/lib/api"
import { connectionOf, GROUPS, KINDS, shown, valuesOf } from "./kinds"

const NAMES: Record<string, string> = {
  docker: "Docker on this machine",
  "this-computer": "This computer, not isolated",
}
const kindName = (kind: string) => KINDS[kind]?.name ?? NAMES[kind] ?? kind
const NEW_HOST_KEY =
  "It shows another key or certificate than before. Test it and confirm the new one."
const gpus = (g: AdminPlace["gpus"]) =>
  g?.count ? `${g.count} × ${g.models.join(", ")}` : "None"

function PlaceForm(props: { place?: AdminPlace; onDone: () => void }) {
  const old = props.place
  const [kind, setKind] = useState(old?.kind ?? "docker-ssh")
  const [name, setName] = useState(old?.name ?? "")
  const [most, setMost] = useState(String(old?.max_running ?? ""))
  const [values, setValues] = useState(() => valuesOf(kind, old?.config))
  const [touched, setTouched] = useState(!old)
  const [tested, setTested] = useState<{
    host_key?: string
    gpus?: AdminPlace["gpus"]
  }>()
  const [trusted, setTrusted] = useState(false)
  const [doing, setDoing] = useState("")
  const [problem, setProblem] = useState("")
  const { about, warn, get, confirm, slow } = KINDS[kind]
  const ready = !touched || (!!tested && (!confirm || trusted))
  const wait = slow?.(values)

  const untest = () => {
    setTouched(true)
    setTested(undefined)
    setTrusted(false)
  }
  const connect = () => connectionOf(kind, values, old?.config)
  const run = async (what: string, fn: () => Promise<void>) => {
    setDoing(what)
    setProblem("")
    try {
      await fn()
    } catch (e) {
      setProblem(said(e))
    }
    setDoing("")
  }
  const test = () =>
    run("Testing…", async () => {
      untest()
      const found = await admin.testPlace({ kind, ...connect() })
      if (!found.ok)
        throw new Error(
          `It could not connect: ${found.reason ?? "unknown error"}`
        )
      if (confirm && !found.host_key)
        throw new Error(`It connected, but showed no ${confirm}.`)
      setTested(found)
    })
  const save = () =>
    run("Saving…", async () => {
      const body = {
        name: name.trim(),
        max_running: most === "" ? null : Number(most),
        ...(touched ? connect() : {}),
        ...(touched && confirm ? { host_key: tested!.host_key } : {}),
      }
      await (old
        ? admin.changePlace(old.id, body)
        : admin.addPlace({ ...body, kind }))
      props.onDone()
    })
  const keep = old
    ? "Paste it again only to change or test the connection. It is never shown."
    : "It is kept encrypted and never shown again."

  return (
    <DialogContent className="sm:max-w-lg">
      <form
        className="contents"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <DialogHeader>
          <DialogTitle>{old ? `Edit ${old.name}` : "Add a place"}</DialogTitle>
          <DialogDescription>
            Another machine or service where sandboxes can run.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Field label="Kind">
            {(id) => (
              <NativeSelect
                id={id}
                className="w-full"
                disabled={!!old}
                value={kind}
                onChange={(e) => {
                  setKind(e.target.value)
                  setValues(valuesOf(e.target.value))
                  untest()
                }}
              >
                {GROUPS.map((group) => (
                  <NativeSelectOptGroup key={group} label={group}>
                    {Object.entries(KINDS)
                      .filter(([, k]) => k.group === group)
                      .map(([value, k]) => (
                        <NativeSelectOption key={value} value={value}>
                          {k.name}
                        </NativeSelectOption>
                      ))}
                  </NativeSelectOptGroup>
                ))}
              </NativeSelect>
            )}
          </Field>
          {(about || get) && (
            <p
              role="note"
              className={cn(
                "rounded-lg p-3",
                warn ? "bg-warn-wash text-warn" : "bg-muted"
              )}
            >
              {about}{" "}
              {get && (
                <a
                  className="underline underline-offset-4"
                  href={get.href}
                  target="_blank"
                  rel="noreferrer"
                >
                  {get.text}
                </a>
              )}
            </p>
          )}
          <Field label="Name">
            {(id) => (
              <Input
                id={id}
                required
                maxLength={200}
                placeholder="GPU box"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            )}
          </Field>
          {shown(kind, values).map((f) => {
            const change = (
              e: React.ChangeEvent<
                HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
              >
            ) => {
              setValues({ ...values, [f.key]: e.target.value })
              untest()
            }
            const common = {
              value: values[f.key],
              onChange: change,
              required: f.required && touched,
            }
            return (
              <Field
                key={f.key}
                label={f.label}
                how={f.how}
                note={[f.note, f.secret && keep].filter(Boolean).join(" ")}
              >
                {(id) =>
                  f.type === "choice" ? (
                    <NativeSelect id={id} className="w-full" {...common}>
                      {f.choices!.map(([value, text]) => (
                        <NativeSelectOption key={value} value={value}>
                          {text}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  ) : f.type === "area" ? (
                    <textarea
                      id={id}
                      rows={5}
                      spellCheck={false}
                      placeholder={f.hint}
                      className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
                      {...common}
                    />
                  ) : (
                    <Input
                      id={id}
                      type={f.secret ? "password" : (f.type ?? "text")}
                      autoComplete={f.secret ? "new-password" : undefined}
                      spellCheck={false}
                      placeholder={f.hint}
                      min={f.min}
                      max={f.max}
                      {...common}
                    />
                  )
                }
              </Field>
            )
          })}
          <Field label="Most sandboxes running at once (optional)">
            {(id) => (
              <Input
                id={id}
                type="number"
                min={0}
                placeholder="No limit"
                value={most}
                onChange={(e) => setMost(e.target.value)}
              />
            )}
          </Field>
          {tested && (
            <div
              role="status"
              className="grid gap-2 rounded-lg border border-ok p-3"
            >
              <p className="font-medium text-ok">It works.</p>
              {confirm && (
                <>
                  <p>
                    {confirm === "certificate"
                      ? "Fingerprint of its certificate"
                      : "Host key"}
                    :{" "}
                    <span className="font-mono text-xs break-all">
                      {tested.host_key}
                    </span>
                    {confirm === "host key" && (
                      <>
                        <br />
                        GPUs: {gpus(tested.gpus)}
                      </>
                    )}
                  </p>
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 shrink-0 accent-primary"
                      checked={trusted}
                      onChange={(e) => setTrusted(e.target.checked)}
                    />
                    I trust this {confirm}. The service connects only to a
                    machine that shows it.
                  </label>
                </>
              )}
            </div>
          )}
          {wait && <p className="text-xs text-muted-foreground">{wait}</p>}
          <Problem>{problem}</Problem>
        </DialogBody>
        <DialogFooter>
          {!ready && !doing && (
            <p className="text-xs text-muted-foreground sm:mr-auto">
              {tested
                ? `Confirm the ${confirm} to save.`
                : "Test it before you save."}
            </p>
          )}
          <Button
            variant="outline"
            disabled={!!doing}
            onClick={() => void test()}
          >
            {doing === "Testing…" ? doing : "Test the connection"}
          </Button>
          <Button type="submit" disabled={!!doing || !ready}>
            {doing === "Saving…" ? doing : "Save"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  )
}

export function Places() {
  const { found, problem, act, load } = useLive(admin.places)
  const [form, setForm] = useState<{ place?: AdminPlace }>()
  const [confirm, question] = useConfirm()
  return (
    <View
      title="Places"
      about="Where sandboxes run. A new sandbox goes to the default place unless it asks for another."
      problem={problem}
    >
      {found && (
        <Table
          heads={["Name", "Kind", "State", "GPUs", "Sandboxes", ""]}
          empty="No places."
        >
          {found.map((p) => (
            <tr key={p.id}>
              <Named
                name={p.default ? `${p.name} (default)` : p.name}
                id={p.id}
              />
              <td>{kindName(p.kind)}</td>
              <Mark
                good={p.enabled && p.available && !p.asleep}
                bad={p.enabled && !p.available}
                note={
                  !p.available &&
                  /(host key|certificate) changed/i.test(p.reason ?? "")
                    ? NEW_HOST_KEY
                    : p.asleep
                      ? "It starts when a sandbox on it does."
                      : p.reason
                }
              >
                {!p.enabled
                  ? "Off"
                  : !p.available
                    ? "Unavailable"
                    : p.asleep
                      ? "Asleep"
                      : "Available"}
              </Mark>
              <td>{gpus(p.gpus)}</td>
              <td>
                {p.sandboxes}
                {p.max_running !== null && (
                  <div className="text-xs text-muted-foreground">
                    {p.max_running} running at most
                  </div>
                )}
              </td>
              <Actions>
                {!p.default && p.enabled && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      void act(() => admin.changePlace(p.id, { default: true }))
                    }
                  >
                    Make default
                  </Button>
                )}
                {!(p.default && p.enabled) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      void act(() =>
                        admin.changePlace(p.id, { enabled: !p.enabled })
                      )
                    }
                  >
                    {p.enabled ? "Turn off" : "Turn on"}
                  </Button>
                )}
                {p.kind in KINDS && (
                  <>
                    <Button
                      title="Edit"
                      aria-label="Edit"
                      size="icon-sm"
                      variant="ghost"
                      onClick={() => setForm({ place: p })}
                    >
                      <PencilIcon />
                    </Button>
                    <Button
                      title="Delete"
                      aria-label="Delete"
                      size="icon-sm"
                      variant="ghost"
                      className="text-destructive"
                      onClick={() =>
                        confirm({
                          title: `Delete the place ${p.name}?`,
                          about:
                            "The service forgets how to connect to it. Nothing on that machine is deleted.",
                          yes: "Delete",
                          then: () => void act(() => admin.removePlace(p.id)),
                        })
                      }
                    >
                      <Trash2Icon />
                    </Button>
                  </>
                )}
              </Actions>
            </tr>
          ))}
        </Table>
      )}
      <Button className="justify-self-start" onClick={() => setForm({})}>
        Add a place
      </Button>
      <Dialog
        open={!!form}
        onOpenChange={(open) => !open && setForm(undefined)}
      >
        {form && (
          <PlaceForm
            place={form.place}
            onDone={() => {
              setForm(undefined)
              void load()
            }}
          />
        )}
      </Dialog>
      {question}
    </View>
  )
}
