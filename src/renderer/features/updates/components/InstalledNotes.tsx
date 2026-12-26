import { CaretRightIcon } from '@phosphor-icons/react'
import type { Release, WhatsNew } from '#contract/Updates'
import { formatReleaseDay } from '#lib/format'
import { Button } from '#ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '#ui/collapsible'
import { splitReleases } from '../utils/releaseSections'
import { PopoverHeading } from './PopoverHeading'
import { ReleaseHeading, ReleaseList } from './ReleaseList'
import { type Destination, ReleaseNotes } from './ReleaseNotes'

const subtitleOf = (release: Release | undefined, updatedFrom: string | undefined) => {
  if (release === undefined) {
    return 'No release notes yet'
  }

  const released = `Released ${formatReleaseDay(release.date)}`

  return updatedFrom === undefined ? released : `${released} · You had ${updatedFrom}`
}

function EarlierVersions({
  releases,
  onOpen,
}: {
  readonly releases: ReadonlyArray<Release>
  readonly onOpen: (destination: Destination) => void
}) {
  if (releases.length === 0) {
    return null
  }

  return (
    <Collapsible>
      <CollapsibleTrigger
        render={
          <Button
            variant="ghost"
            className="group h-9 w-full justify-start gap-2 rounded-xl px-3 text-[12.5px] font-normal text-muted-foreground"
          />
        }
      >
        <CaretRightIcon className="size-[13px] transition-transform group-data-panel-open:rotate-90" />
        Earlier versions
      </CollapsibleTrigger>
      <CollapsibleContent>
        {releases.map((release) => (
          <div key={release.version}>
            <ReleaseHeading release={release} />
            <ReleaseNotes release={release} onOpen={onOpen} />
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  )
}

export function InstalledNotes({
  whatsNew,
  onOpen,
  onClose,
}: {
  readonly whatsNew: WhatsNew
  readonly onOpen: (destination: Destination) => void
  readonly onClose: () => void
}) {
  const { opened, earlier } = splitReleases(whatsNew)

  return (
    <>
      <PopoverHeading
        title={
          whatsNew.updatedFrom === undefined
            ? `Wenbu ${whatsNew.version}`
            : `Updated to Wenbu ${whatsNew.version}`
        }
        subtitle={subtitleOf(opened[0], whatsNew.updatedFrom)}
        onClose={onClose}
      />
      <ReleaseList releases={opened} onOpen={onOpen}>
        <EarlierVersions releases={earlier} onOpen={onOpen} />
      </ReleaseList>
    </>
  )
}
