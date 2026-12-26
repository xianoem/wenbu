import { useAtomSet } from '@effect/atom-react'
import {
  ArrowClockwiseIcon,
  BookOpenIcon,
  DotsThreeIcon,
  FolderOpenIcon,
} from '@phosphor-icons/react'
import type { MangaRun } from '#contract/Manga'
import { formatMoment, formatUsd } from '#lib/format'
import { mangaEditorAtom, screenAtom, viewerAtom } from '#lib/navigation'
import { Button } from '#ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '#ui/dropdown-menu'
import { NotEnoughSpaceNotice } from '../../storage/NotEnoughSpaceNotice'
import { removeMangaRunAtom } from '../manga'
import { formatDuration, pagesToTranslate, secondsBetween } from '../utils/queueTime'
import { failedPages, folderName, retryLabel } from '../utils/runText'
import { MangaCover } from './MangaCover'

const pagesText = (run: MangaRun) => {
  const todo = pagesToTranslate(run)

  return run.pages.done === todo
    ? `${run.pages.total} pages`
    : `${run.pages.done + run.pages.skipped} of ${run.pages.total} pages`
}

const detailsOf = (run: MangaRun) => {
  const seconds =
    run.seconds ??
    (run.finishedAt === undefined ? undefined : secondsBetween(run.startedAt, run.finishedAt))

  return [
    run.status === 'cancelled' ? 'Cancelled' : undefined,
    pagesText(run),
    seconds === undefined ? undefined : formatDuration(seconds),
    run.usage.costUsd === undefined ? undefined : formatUsd(run.usage.costUsd),
    formatMoment(run.startedAt),
  ]
    .filter((part) => part !== undefined)
    .join(' · ')
}

function Problem({ run }: { readonly run: MangaRun }) {
  if (run.space !== undefined) {
    return null
  }

  if (run.error !== undefined) {
    return <span className="text-[12.5px] text-destructive">{run.error}</span>
  }

  if (run.pages.failed === 0) {
    return null
  }

  return (
    <span
      className="text-[12.5px] text-warning"
      title={run.problems.map(({ page, message }) => `${page}: ${message}`).join('\n')}
    >
      {failedPages(run.pages.failed, run.problems)}
    </span>
  )
}

export function HistoryRow({
  run,
  readable,
  onRetry,
}: {
  readonly run: MangaRun
  /** Galleries opens only folders under its Gallery Roots. */
  readonly readable: boolean
  /** Absent when the folder has a later run or is in the queue. */
  readonly onRetry: (() => void) | undefined
}) {
  const remove = useAtomSet(removeMangaRunAtom)
  const openEditor = useAtomSet(mangaEditorAtom)
  const openViewer = useAtomSet(viewerAtom)
  const openScreen = useAtomSet(screenAtom)
  const retry = retryLabel(run.status, run.pages.failed)

  const read = () => {
    openViewer({ folder: run.readFolder ?? run.folder, page: 0, version: 'translated' })
    openScreen('galleries')
  }

  return (
    <div className="py-2.5">
      <div className="flex items-center gap-3">
        <MangaCover cover={run.cover} className="h-[50px] w-9 rounded-[7px]" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-medium" title={run.folder}>
            {folderName(run.folder)}
          </span>
          <span className="truncate text-[12.5px] text-muted-foreground" title={run.presetName}>
            {detailsOf(run)}
          </span>
          <Problem run={run} />
        </div>
        {retry === undefined || onRetry === undefined ? null : (
          <Button variant="outline" className="rounded-full px-3.5" onClick={onRetry}>
            <ArrowClockwiseIcon />
            {retry}
          </Button>
        )}
        {run.pages.done + run.pages.skipped === 0 ? null : (
          <Button
            variant="ghost"
            className="rounded-full px-3"
            onClick={readable ? read : () => window.wenbu.revealPath(run.outputFolder)}
          >
            {readable ? <BookOpenIcon /> : <FolderOpenIcon />}
            {readable ? 'Read' : 'Open folder'}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                aria-label="More"
                className="rounded-full text-muted-foreground"
              />
            }
          >
            <DotsThreeIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => window.wenbu.revealPath(run.outputFolder)}>
              Show the translated pages
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => window.wenbu.revealPath(run.folder)}>
              Show the original pages
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => openEditor(run.folder)}>
              Translate by hand
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => remove({ payload: { runId: run.id } })}>
              Remove from history
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {run.space === undefined ? null : (
        <NotEnoughSpaceNotice className="mt-2.5" space={run.space} />
      )}
    </div>
  )
}
