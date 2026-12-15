import { BrigadeMark } from '@/components/brigade-mark'
import { cn } from '@/lib/utils'

/** Centered column with the brand mark, shared by every onboarding step. */
export function Shell({
  title,
  description,
  children,
  wide,
}: {
  title?: string
  description?: string
  children?: React.ReactNode
  /** Room for cards side by side (the plans). */
  wide?: boolean
}) {
  return (
    <main className="flex min-h-svh items-center justify-center px-4 py-12">
      <div className={cn('flex w-full flex-col gap-7', wide ? 'max-w-3xl' : 'max-w-md')}>
        <div className="flex flex-col items-center gap-4 text-center">
          <BrigadeMark className="size-14" />
          {title && (
            <div className="flex flex-col gap-1.5">
              <h1 className="text-3xl font-extrabold tracking-tight">{title}</h1>
              {description && <p className="text-sm text-muted-foreground">{description}</p>}
            </div>
          )}
        </div>
        {children}
      </div>
    </main>
  )
}
