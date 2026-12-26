import type { ReactNode } from 'react'
import type { Release } from '#contract/Updates'
import { formatReleaseDay } from '#lib/format'
import { ScrollArea } from '#ui/scroll-area'
import { type Destination, ReleaseNotes } from './ReleaseNotes'

export function ReleaseHeading({ release }: { readonly release: Release }) {
  return (
    <div className="flex items-baseline gap-2 px-3 pt-3 pb-1">
      <span className="text-[13px] font-semibold tabular-nums">{release.version}</span>
      <span className="text-xs text-muted-foreground">{formatReleaseDay(release.date)}</span>
    </div>
  )
}

/** The popover's title already names the first release. */
export function ReleaseList({
  releases,
  onOpen,
  children,
}: {
  readonly releases: ReadonlyArray<Release>
  readonly onOpen?: (destination: Destination) => void
  readonly children?: ReactNode
}) {
  return (
    <ScrollArea className="**:data-[slot=scroll-area-viewport]:max-h-[min(520px,calc(var(--available-height)-170px))]">
      {releases.map((release, index) => (
        <div key={release.version}>
          {index === 0 ? null : <ReleaseHeading release={release} />}
          <ReleaseNotes release={release} {...(onOpen === undefined ? {} : { onOpen })} />
        </div>
      ))}
      {children}
    </ScrollArea>
  )
}
