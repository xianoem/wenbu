import { ImagesIcon } from '@phosphor-icons/react'
import { cn } from 'cn'
import { Thumbnail } from '../../galleries/components/Thumbnail'

export function MangaCover({
  cover,
  className,
}: {
  readonly cover: string | undefined
  readonly className: string
}) {
  if (cover === undefined) {
    return (
      <span
        className={cn(
          'flex shrink-0 items-center justify-center bg-muted text-muted-foreground',
          className,
        )}
      >
        <ImagesIcon />
      </span>
    )
  }

  return <Thumbnail file={cover} version={0} className={cn('shrink-0', className)} />
}
