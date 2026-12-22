import { useState } from "react"

import {
  Actions,
  day,
  Table,
  useConfirm,
  useLive,
  View,
} from "@/components/parts"
import { Field } from "@/components/form"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { admin } from "@/lib/admin"

export function AccessKeys({ owner }: { owner: string | null }) {
  const { found, problem, act } = useLive(admin.keys)
  const [confirm, question] = useConfirm()
  const [name, setName] = useState("")
  const [user, setUser] = useState(owner ?? "")
  const [made, setMade] = useState("")
  return (
    <View
      title="Access keys"
      about="With an access key, a person or a program uses the sandboxes of one user: on this page, in agent-dock, or in Claude Code and other MCP clients at /mcp. Use the same user name as in Agentry to share its sandboxes."
      problem={problem}
    >
      {found && (
        <Table
          heads={["Name", "User", "Created", ""]}
          empty="No access keys yet."
        >
          {found.map((k) => (
            <tr key={k.id}>
              <td>{k.name}</td>
              <td>{k.owner}</td>
              <td>{day(k.created_at)}</td>
              <Actions>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive"
                  onClick={() =>
                    confirm({
                      title: `Revoke ${k.name}?`,
                      about: "Everything that uses this key stops working.",
                      yes: "Revoke",
                      then: () => void act(() => admin.removeKey(k.id)),
                    })
                  }
                >
                  Revoke
                </Button>
              </Actions>
            </tr>
          ))}
        </Table>
      )}
      <form
        className="flex flex-wrap items-end gap-3 rounded-xl border bg-card p-4"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault()
          void act(async () => {
            setMade("")
            setMade((await admin.addKey(name.trim(), user.trim())).key)
            setName("")
          })
        }}
      >
        <Field label="Name">
          {(id) => (
            <Input
              id={id}
              required
              maxLength={200}
              placeholder="Such as Claude Code"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        <Field label="User">
          {(id) => (
            <Input
              id={id}
              required
              maxLength={200}
              spellCheck={false}
              value={user}
              onChange={(e) => setUser(e.target.value)}
            />
          )}
        </Field>
        <Button type="submit">Create key</Button>
        {made && (
          <div role="status" className="w-full text-sm">
            Copy this key now. It is not shown again.
            <div className="mt-1 rounded-lg bg-muted p-2 font-mono break-all select-all">
              {made}
            </div>
          </div>
        )}
      </form>
      {question}
    </View>
  )
}
