import { XIcon } from '@phosphor-icons/react'
import { Button } from '#ui/button'

export function PopoverHeading({
  title,
  subtitle,
  onClose,
}: {
  readonly title: string
  readonly subtitle: string
  readonly onClose: () => void
}) {
  return (
    <div className="flex items-start px-3 pt-3 pb-1">
      <div>
        <div className="text-[15px] font-semibold">{title}</div>
        <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">{subtitle}</div>
      </div>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Close"
        className="ml-auto text-muted-foreground"
        onClick={onClose}
      >
        <XIcon />
      </Button>
    </div>
  )
}
