import { useAtomSet } from '@effect/atom-react'
import { FolderPlusIcon } from '@phosphor-icons/react'
import { cn } from 'cn'
import type { MangaQueue, MangaRun } from '#contract/Manga'
import { Button } from '#ui/button'
import { NotEnoughSpaceNotice } from '../../storage/NotEnoughSpaceNotice'
import { holdMangaQueueAtom } from '../manga'
import { formatAbout, queueProgress } from '../utils/queueTime'
import { RunningFolder } from './RunningFolder'
import { WaitingFolders } from './WaitingFolders'

const headingOf = (run: MangaRun | undefined, queue: MangaQueue) => {
  const { position, folders } = queueProgress(run, queue)

  if (run !== undefined) {
    return folders === 1 ? 'Translating 1 folder' : `Translating ${position} of ${folders} folders`
  }

  if (!queue.held) {
    return 'Getting the next folder ready'
  }

  return queue.folders.length === 1 ? '1 folder waiting' : `${queue.folders.length} folders waiting`
}

const timeOf = (run: MangaRun | undefined, queue: MangaQueue, perPage: number | undefined) => {
  if (run !== undefined && queue.held) {
    return 'stops after this folder'
  }

  return perPage === undefined
    ? undefined
    : `${formatAbout(perPage * queueProgress(run, queue).pagesLeft)} left`
}

function HoldButton({ running, queue }: { readonly running: boolean; readonly queue: MangaQueue }) {
  const hold = useAtomSet(holdMangaQueueAtom)

  if (queue.folders.length === 0 || (!running && !queue.held)) {
    return null
  }

  if (!running) {
    return (
      <Button className="rounded-full px-4" onClick={() => hold({ payload: { held: false } })}>
        Resume
      </Button>
    )
  }

  return (
    <Button
      variant="ghost"
      className="rounded-full px-3"
      onClick={() => hold({ payload: { held: !queue.held } })}
    >
      {queue.held ? 'Keep going' : 'Stop after this folder'}
    </Button>
  )
}

export function QueueCard({
  run,
  queue,
  perPage,
  dragging,
}: {
  readonly run: MangaRun | undefined
  readonly queue: MangaQueue
  readonly perPage: number | undefined
  readonly dragging: boolean
}) {
  const hold = useAtomSet(holdMangaQueueAtom)
  const time = timeOf(run, queue, perPage)
  const { problem } = queue

  return (
    <section aria-label="Manga queue" className="rounded-3xl bg-card p-2 shadow-card">
      <div className="flex min-h-[46px] items-center gap-3 pt-1.5 pr-1 pb-2 pl-3.5">
        <p className="min-w-0 flex-1 truncate">
          <span className="font-medium">{headingOf(run, queue)}</span>
          {time === undefined ? null : (
            <span className="text-[12.5px] text-muted-foreground"> · {time}</span>
          )}
        </p>
        <HoldButton running={run !== undefined} queue={queue} />
      </div>
      {problem?.space === undefined ? null : (
        <NotEnoughSpaceNotice
          className="mb-1"
          space={problem.space}
          onRetry={() => hold({ payload: { held: false } })}
        />
      )}
      {problem === undefined || problem.space !== undefined ? null : (
        <p role="alert" className="px-3.5 pb-2 text-[13px] text-destructive">
          {problem.message}
        </p>
      )}
      {run === undefined ? null : <RunningFolder run={run} perPage={perPage} />}
      {queue.folders.length === 0 ? null : (
        <WaitingFolders folders={queue.folders} perPage={perPage} />
      )}
      <div
        className={cn(
          'mt-1 flex items-center justify-center gap-2.5 rounded-[18px] border-[1.5px] border-dashed p-2.5 text-muted-foreground transition-colors',
          dragging && 'border-ring bg-muted text-foreground',
        )}
      >
        <FolderPlusIcon className="size-[18px]" />
        Drop more folders here
      </div>
    </section>
  )
}
