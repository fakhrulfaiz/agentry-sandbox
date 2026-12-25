import { useState } from "react"

import { Field } from "@/components/form"
import { Button } from "@/components/ui/button"
import {
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import type { AccessKey } from "@/lib/admin"
import type { KeyLimits } from "@/lib/api"

export const ALL: KeyLimits = { sandboxes: true, computers: "use" }
const isAll = (m: KeyLimits) => m.sandboxes && m.computers === "use" && !m.apps

/** What goes to the service: nothing at all for a key that may do everything. */
export const wire = (m: KeyLimits) => (isAll(m) ? null : m)

/** What a key may, in a few words. */
export function mayWords(m: KeyLimits | null) {
  if (!m || isAll(m)) return "Everything"
  const where = m.apps ? ` in ${m.apps.join(", ")}` : ""
  return [
    m.sandboxes ? "Sandboxes" : "",
    m.computers === "use"
      ? `use windows${where}`
      : m.computers === "look"
        ? `look at windows${where}`
        : "",
  ]
    .filter(Boolean)
    .join(", ")
    .replace(/^./, (c) => c.toUpperCase())
}

/** The choices of what a key may. */
export function MayFields(props: {
  value: KeyLimits
  onChange: (next: KeyLimits) => void
}) {
  const { value, onChange } = props
  const [apps, setApps] = useState(value.apps?.join(", ") ?? "")
  return (
    <>
      <Field label="Sandboxes">
        {(id) => (
          <NativeSelect
            id={id}
            value={value.sandboxes ? "yes" : "no"}
            onChange={(e) =>
              onChange({ ...value, sandboxes: e.target.value === "yes" })
            }
          >
            <NativeSelectOption value="yes">Use</NativeSelectOption>
            <NativeSelectOption value="no">Nothing</NativeSelectOption>
          </NativeSelect>
        )}
      </Field>
      <Field label="Windows of own computers">
        {(id) => (
          <NativeSelect
            id={id}
            value={value.computers}
            onChange={(e) =>
              onChange({
                ...value,
                computers: e.target.value as KeyLimits["computers"],
              })
            }
          >
            <NativeSelectOption value="use">Look and use</NativeSelectOption>
            <NativeSelectOption value="look">Only look</NativeSelectOption>
            <NativeSelectOption value="no">Nothing</NativeSelectOption>
          </NativeSelect>
        )}
      </Field>
      {value.computers !== "no" && (
        <Field label="Only these programs">
          {(id) => (
            <Input
              id={id}
              spellCheck={false}
              placeholder="All, or such as EXCEL.EXE"
              value={apps}
              onChange={(e) => {
                setApps(e.target.value)
                const list = e.target.value
                  .split(",")
                  .map((a) => a.trim())
                  .filter(Boolean)
                onChange({
                  sandboxes: value.sandboxes,
                  computers: value.computers,
                  ...(list.length > 0 ? { apps: list } : {}),
                })
              }}
            />
          )}
        </Field>
      )}
    </>
  )
}

export function ChangeKey(props: {
  of: AccessKey
  onSave: (next: KeyLimits | null) => void
}) {
  const [may, setMay] = useState(props.of.may ?? ALL)
  return (
    <DialogContent>
      <DialogHeader>
        <DialogTitle>What {props.of.name} may do</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            props.onSave(wire(may))
          }}
        >
          <MayFields value={may} onChange={setMay} />
          <Button type="submit" className="justify-self-end">
            Save
          </Button>
        </form>
      </DialogBody>
    </DialogContent>
  )
}
