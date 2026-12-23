import { useId } from "react"

import { cn } from "cn"

/** A label over its control. The control gets the id to belong to it. */
export function Field(props: {
  label: string
  note?: string | null
  /** Steps to find what goes in here, behind a question. */
  how?: string[]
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
      {props.how && (
        <details className="text-xs">
          <summary className="w-fit cursor-pointer rounded-sm font-medium text-primary outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
            Where do I get this?
          </summary>
          <ol className="mt-2 grid list-decimal gap-1.5 rounded-lg bg-muted py-3 pr-3 pl-7">
            {props.how.map((step) => (
              <li key={step} className="break-words">
                {step}
              </li>
            ))}
          </ol>
        </details>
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
