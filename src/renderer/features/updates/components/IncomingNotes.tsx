import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import type { Release } from '#contract/Updates'
import { formatBytes, formatReleaseDay } from '#lib/format'
import { Button } from '#ui/button'
import { Spinner } from '#ui/spinner'
import { incomingNotesAtom } from '../updates'
import type { IncomingUpdate } from '../utils/incomingUpdate'
import { DownloadBar } from './DownloadBar'
import { PopoverHeading } from './PopoverHeading'
import { ReleaseList } from './ReleaseList'

const subtitleOf = (release: Release | undefined, installed: string) =>
  release === undefined
    ? `You have ${installed}`
    : `Released ${formatReleaseDay(release.date)} · You have ${installed}`

function Notes({
  result,
}: {
  readonly result: AsyncResult.AsyncResult<ReadonlyArray<Release>, unknown>
}) {
  if (AsyncResult.isSuccess(result)) {
    return <ReleaseList releases={result.value} />
  }

  if (AsyncResult.isFailure(result)) {
    return (
      <p className="px-3 py-2 text-[12.5px] text-muted-foreground">
        The release notes couldn't be loaded.
      </p>
    )
  }

  return (
    <div className="flex items-center gap-2.5 px-3 py-2 text-[12.5px] text-muted-foreground">
      <Spinner className="size-3.5" />
      Loading the release notes
    </div>
  )
}

function Footer({
  incoming,
  onRestart,
}: {
  readonly incoming: IncomingUpdate
  readonly onRestart: () => void
}) {
  if (incoming.ready) {
    return (
      <div className="flex items-center gap-3 rounded-2xl bg-muted px-3.5 py-3">
        <p className="flex-1 text-xs text-muted-foreground">
          Or it installs by itself when you quit Wenbu
        </p>
        <Button className="rounded-full px-4 text-[13px]" onClick={onRestart}>
          Restart and update
        </Button>
      </div>
    )
  }

  const { progress } = incoming

  return (
    <div className="flex flex-col gap-2 rounded-2xl bg-muted px-3.5 py-3">
      <div className="flex text-[12.5px]">
        Downloading
        {progress === undefined ? null : (
          <span className="ml-auto text-muted-foreground tabular-nums">
            {formatBytes(progress.transferred)} of {formatBytes(progress.total)}
          </span>
        )}
      </div>
      <DownloadBar progress={progress} />
    </div>
  )
}

export function IncomingNotes({
  incoming,
  installed,
  onRestart,
  onClose,
}: {
  readonly incoming: IncomingUpdate
  readonly installed: string
  readonly onRestart: () => void
  readonly onClose: () => void
}) {
  const result = useAtomValue(incomingNotesAtom(incoming.version))
  const latest = AsyncResult.isSuccess(result) ? result.value[0] : undefined

  return (
    <>
      <PopoverHeading
        title={`Wenbu ${incoming.version} is ${incoming.ready ? 'ready' : 'on its way'}`}
        subtitle={subtitleOf(latest, installed)}
        onClose={onClose}
      />
      <Notes result={result} />
      <Footer incoming={incoming} onRestart={onRestart} />
    </>
  )
}
