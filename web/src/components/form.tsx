import { useId } from "react"

import { cn } from "cn"

/** A label over its control. The control gets the id to belong to it. */
export function Field(props: {
  label: string
  note?: string | null
  className?: string
  children: (id: string) => React.ReactNode
}) {
  const id = useId()
  return (
    <div className={cn("grid min-w-0 content-start gap-1.5", props.className)}>
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        {props.label}
      </label>
      {props.children(id)}
      {props.note && (
        <p className="text-xs text-muted-foreground">{props.note}</p>
      )}
    </div>
  )
}

export const Problem = ({ children }: { children: React.ReactNode }) =>
  children ? (
    <p role="alert" className="text-sm text-destructive">
      {children}
    </p>
  ) : null

export const Quiet = ({ children }: { children: React.ReactNode }) => (
  <p className="p-4 text-sm text-muted-foreground">{children}</p>
)
