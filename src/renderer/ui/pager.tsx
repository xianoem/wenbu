import { CaretLeftIcon, CaretRightIcon } from '@phosphor-icons/react'
import { Button } from '#ui/button'

/** Shows nothing while everything fits on one page. */
export function Pager({
  current,
  last,
  start,
  shown,
  total,
  onChange,
}: {
  readonly current: number
  readonly last: number
  readonly start: number
  readonly shown: number
  readonly total: number
  readonly onChange: (page: number) => void
}) {
  if (last === 0) {
    return null
  }

  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <span className="tabular-nums">
        {start + 1}–{start + shown} of {total}
      </span>
      <Button
        variant="secondary"
        size="icon-sm"
        className="rounded-full"
        aria-label="Previous page"
        disabled={current === 0}
        onClick={() => onChange(current - 1)}
      >
        <CaretLeftIcon />
      </Button>
      <Button
        variant="secondary"
        size="icon-sm"
        className="rounded-full"
        aria-label="Next page"
        disabled={current === last}
        onClick={() => onChange(current + 1)}
      >
        <CaretRightIcon />
      </Button>
    </div>
  )
}
