import { useState } from "react"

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
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { admin, type AdminPlace } from "@/lib/admin"
import { said } from "@/lib/api"

/** The kinds that can be added; `machine` ones are reached over SSH and need their host key confirmed. */
const KINDS: Record<
  string,
  { name: string; machine?: boolean; secret: string }
> = {
  "docker-ssh": {
    name: "Docker over SSH",
    machine: true,
    secret: "private_key",
  },
  "ssh-machine": {
    name: "Machine over SSH",
    machine: true,
    secret: "private_key",
  },
  "docker-sbx": { name: "Docker Sandboxes (sbx)", secret: "docker_pat" },
  e2b: { name: "E2B", secret: "api_key" },
  daytona: { name: "Daytona", secret: "api_key" },
}
const NAMES: Record<string, string> = {
  docker: "Docker on this machine",
  "this-computer": "This computer, not isolated",
}
const kindName = (kind: string) => KINDS[kind]?.name ?? NAMES[kind] ?? kind
const NEW_HOST_KEY = "Its host key changed. Test it and confirm the new key."
const gpus = (g: AdminPlace["gpus"]) =>
  g?.count ? `${g.count} × ${g.models.join(", ")}` : "None"

function PlaceForm(props: { place?: AdminPlace; onDone: () => void }) {
  const old = props.place
  const [kind, setKind] = useState(old?.kind ?? "docker-ssh")
  const [name, setName] = useState(old?.name ?? "")
  const [most, setMost] = useState(String(old?.max_running ?? ""))
  const [connection, setConnection] = useState({
    url: old?.config.url ?? "",
    template: old?.config.template ?? "",
    timeout: String(old?.config.timeout_s ?? ""),
    snapshot: old?.config.snapshot ?? "",
    image: old?.config.image ?? "",
    target: old?.config.target ?? "",
    disk: String(old?.config.disk_gb ?? ""),
    idle: String(old?.config.idle_minutes ?? ""),
    username: old?.config.docker_username ?? "",
    secret: "",
  })
  const [touched, setTouched] = useState(!old)
  const [tested, setTested] = useState<{
    host_key?: string
    gpus?: AdminPlace["gpus"]
  }>()
  const [trusted, setTrusted] = useState(false)
  const [doing, setDoing] = useState("")
  const [problem, setProblem] = useState("")
  const { machine, secret: secretName } = KINDS[kind]
  const ready = !touched || (!!tested && (!machine || trusted))

  const untest = () => {
    setTouched(true)
    setTested(undefined)
    setTrusted(false)
  }
  const set = (key: keyof typeof connection) => ({
    value: connection[key],
    spellCheck: false,
    onChange: (
      e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>
    ) => {
      setConnection({ ...connection, [key]: e.target.value })
      untest()
    },
  })
  const connect = () => {
    const c = connection
    return {
      config: machine
        ? { url: c.url.trim() }
        : kind === "e2b"
          ? {
              template: c.template.trim() || "base",
              ...(c.timeout ? { timeout_s: Number(c.timeout) } : {}),
            }
          : kind === "daytona"
            ? {
                ...(old?.config.api_url
                  ? { api_url: old.config.api_url }
                  : {}),
                ...(c.snapshot.trim() ? { snapshot: c.snapshot.trim() } : {}),
                ...(c.image.trim() ? { image: c.image.trim() } : {}),
                ...(c.target.trim() ? { target: c.target.trim() } : {}),
                ...(c.disk ? { disk_gb: Number(c.disk) } : {}),
                ...(c.idle ? { idle_minutes: Number(c.idle) } : {}),
              }
            : {
                mode: "local",
                ...(c.username.trim()
                  ? { docker_username: c.username.trim() }
                  : {}),
              },
      ...(c.secret.trim() ? { secrets: { [secretName]: c.secret } } : {}),
    }
  }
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
      if (machine && !found.host_key)
        throw new Error("It connected, but the machine showed no host key.")
      setTested(found)
    })
  const save = () =>
    run("Saving…", async () => {
      const body = {
        name: name.trim(),
        max_running: most === "" ? null : Number(most),
        ...(touched ? connect() : {}),
        ...(touched && machine ? { host_key: tested!.host_key } : {}),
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
    <DialogContent className="max-h-[90svh] overflow-auto">
      <form
        className="grid gap-4"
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
        <Field label="Kind">
          {(id) => (
            <NativeSelect
              id={id}
              disabled={!!old}
              value={kind}
              onChange={(e) => {
                setKind(e.target.value)
                setConnection({ ...connection, secret: "" })
                untest()
              }}
            >
              {Object.entries(KINDS).map(([value, k]) => (
                <NativeSelectOption key={value} value={value}>
                  {k.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
        </Field>
        {kind === "ssh-machine" && (
          <p role="note" className="text-sm text-warn">
            Agents work directly on this machine as the SSH user, with its sudo.
            No isolation between sandboxes. Requires passwordless sudo and
            iptables.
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
        {machine && (
          <>
            <Field label="Address">
              {(id) => (
                <Input
                  id={id}
                  required
                  placeholder="ssh://user@host:22"
                  {...set("url")}
                />
              )}
            </Field>
            <Field label="Private key" note={keep}>
              {(id) => (
                <textarea
                  id={id}
                  required={touched}
                  rows={5}
                  className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
                  {...set("secret")}
                />
              )}
            </Field>
          </>
        )}
        {kind === "e2b" && (
          <>
            <Field label="E2B API key" note={keep}>
              {(id) => (
                <Input
                  id={id}
                  type="password"
                  autoComplete="new-password"
                  required={touched && !old}
                  {...set("secret")}
                />
              )}
            </Field>
            <Field label="Template">
              {(id) => (
                <Input id={id} placeholder="base" {...set("template")} />
              )}
            </Field>
            <Field label="Pause after idle seconds">
              {(id) => (
                <Input
                  id={id}
                  type="number"
                  min={60}
                  max={86400}
                  placeholder="3600"
                  {...set("timeout")}
                />
              )}
            </Field>
          </>
        )}
        {kind === "daytona" && (
          <>
            <Field label="Daytona API key" note={keep}>
              {(id) => (
                <Input
                  id={id}
                  type="password"
                  autoComplete="new-password"
                  required={touched && !old}
                  {...set("secret")}
                />
              )}
            </Field>
            <Field
              label="Image (optional)"
              note="Daytona must be able to download it. Empty: the usual image of this service."
            >
              {(id) => (
                <Input id={id} placeholder="debian:12" {...set("image")} />
              )}
            </Field>
            <Field
              label="Daytona snapshot (optional)"
              note="A computer you prepared at Daytona. It is used instead of the image."
            >
              {(id) => <Input id={id} {...set("snapshot")} />}
            </Field>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Region">
                {(id) => <Input id={id} placeholder="us" {...set("target")} />}
              </Field>
              <Field label="Disk in GB">
                {(id) => (
                  <Input
                    id={id}
                    type="number"
                    min={1}
                    max={1000}
                    {...set("disk")}
                  />
                )}
              </Field>
              <Field label="Idle minutes">
                {(id) => (
                  <Input
                    id={id}
                    type="number"
                    min={5}
                    max={1440}
                    placeholder="60"
                    {...set("idle")}
                  />
                )}
              </Field>
            </div>
          </>
        )}
        {kind === "docker-sbx" && (
          <>
            <Field
              label="Docker personal access token (optional)"
              note="Leave it empty when this machine is already signed in to Docker."
            >
              {(id) => (
                <Input
                  id={id}
                  type="password"
                  autoComplete="new-password"
                  {...set("secret")}
                />
              )}
            </Field>
            <Field label="Docker username (needed with a token)">
              {(id) => <Input id={id} {...set("username")} />}
            </Field>
          </>
        )}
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
          <div role="status" className="grid gap-2 text-sm">
            <p className="text-ok">It works.</p>
            {machine && (
              <>
                <p>
                  Host key:{" "}
                  <span className="font-mono text-xs break-all">
                    {tested.host_key}
                  </span>
                  <br />
                  GPUs: {gpus(tested.gpus)}
                </p>
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={trusted}
                    onChange={(e) => setTrusted(e.target.checked)}
                  />
                  I trust this host key. The service connects only to a machine
                  that shows it.
                </label>
              </>
            )}
          </div>
        )}
        <Problem>{problem}</Problem>
        <DialogFooter>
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
                good={p.enabled && p.available}
                bad={p.enabled && !p.available}
                note={
                  !p.available && /host key/i.test(p.reason ?? "")
                    ? NEW_HOST_KEY
                    : p.reason
                }
              >
                {!p.enabled ? "Off" : p.available ? "Available" : "Unavailable"}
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
                      size="sm"
                      variant="ghost"
                      onClick={() => setForm({ place: p })}
                    >
                      Edit
                    </Button>
                    <Button
                      size="sm"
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
                      Delete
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
