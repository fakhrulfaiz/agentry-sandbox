import { useState } from "react"

import { ago, Table, useLive, View } from "@/components/parts"
import { Button } from "@/components/ui/button"
import { api } from "@/lib/api"

const STEP = 100
const MOST = 500

/** What was done with the person's sandboxes and computers, and with which key. */
export function Activity() {
  const [limit, setLimit] = useState(STEP)
  const { found, problem, load } = useLive(() => api.activity(limit))
  return (
    <View
      title="Activity"
      about="What was done, and with which key, for 30 days. Text that was typed, commands after the first word and window titles are not kept."
      problem={problem}
    >
      {found && (
        <Table
          heads={["When", "Key", "What", "Where"]}
          empty="Nothing was done yet."
        >
          {found.map((e) => (
            <tr key={e.id}>
              <td className="whitespace-nowrap">
                <time
                  dateTime={new Date(e.at * 1000).toISOString()}
                  title={new Date(e.at * 1000).toLocaleString()}
                >
                  {ago(e.at)}
                </time>
              </td>
              <td>
                {e.by}
                {e.via === "page" && (
                  <span className="text-muted-foreground"> on the page</span>
                )}
              </td>
              <td>
                {e.did}
                {e.problem && (
                  <p className="text-xs text-destructive">{e.problem}</p>
                )}
              </td>
              <td className="break-all">{e.on ?? ""}</td>
            </tr>
          ))}
        </Table>
      )}
      {found && found.length === limit && limit < MOST && (
        <Button
          className="justify-self-start"
          variant="outline"
          onClick={() => {
            setLimit(MOST)
            setTimeout(() => void load(), 0)
          }}
        >
          Show more
        </Button>
      )}
    </View>
  )
}
