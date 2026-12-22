import {
  ArrowUpIcon,
  FileIcon,
  FolderIcon,
  RotateCwIcon,
  UploadIcon,
} from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"

import { Problem, Quiet } from "@/components/form"
import { Button } from "@/components/ui/button"
import {
  type EntryInfo,
  FileType,
} from "../../../src/envd/gen/filesystem/filesystem_pb"
import { fileUrl, inside, said } from "@/lib/api"

const size = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1024 ** 2
      ? `${(n / 1024).toFixed(1)} KB`
      : `${(n / 1024 ** 2).toFixed(1)} MB`

export function Files({ id, root }: { id: string; root: string }) {
  const [folder, setFolder] = useState(root)
  const [entries, setEntries] = useState<EntryInfo[]>()
  const [problem, setProblem] = useState("")
  const picker = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    try {
      const found = await inside(id).files.listDir({ path: folder, depth: 1 })
      const rank = (e: EntryInfo) => (e.type === FileType.DIRECTORY ? 0 : 1)
      setEntries(
        found.entries.sort(
          (a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)
        )
      )
      setProblem("")
    } catch (e) {
      setEntries([])
      setProblem(said(e))
    }
  }, [id, folder])
  // eslint-disable-next-line react-hooks/set-state-in-effect -- it sets state only after the answer
  useEffect(() => void load(), [load])

  const upload = async (chosen: FileList | null) => {
    try {
      for (const file of chosen ?? [])
        await inside(id).upload(`${folder}/${file.name}`, file)
      await load()
    } catch (e) {
      setProblem(said(e))
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="icon-sm"
          variant="outline"
          aria-label="Folder above"
          disabled={folder === "/"}
          onClick={() =>
            setFolder(folder.slice(0, folder.lastIndexOf("/")) || "/")
          }
        >
          <ArrowUpIcon />
        </Button>
        <code className="min-w-0 flex-1 truncate font-mono text-xs">
          {folder}
        </code>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Read again"
          onClick={() => void load()}
        >
          <RotateCwIcon />
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => picker.current?.click()}
        >
          <UploadIcon /> Upload
        </Button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            void upload(e.target.files).finally(() => (e.target.value = ""))
          }}
        />
      </div>
      <Problem>{problem}</Problem>
      <ul className="min-h-0 flex-1 overflow-auto rounded-lg border bg-card">
        {entries?.length === 0 && !problem && (
          <Quiet>This folder is empty.</Quiet>
        )}
        {entries?.map((e) => {
          const row =
            "flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-muted"
          return (
            <li key={e.path} className="border-b last:border-0">
              {e.type === FileType.FILE ? (
                <a
                  className={row}
                  href={fileUrl(id, e.path)}
                  download={e.name}
                  title={`Download ${e.name}`}
                >
                  <FileIcon className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{e.name}</span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {size(Number(e.size))}
                  </span>
                </a>
              ) : (
                <button className={row} onClick={() => setFolder(e.path)}>
                  <FolderIcon className="size-4 shrink-0 text-primary" />
                  <span className="min-w-0 flex-1 truncate">{e.name}</span>
                </button>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
