import { useAtomSet } from '@effect/atom-react'
import { CaretDownIcon, XIcon } from '@phosphor-icons/react'
import type { MangaRun } from '#contract/Manga'
import { Button } from '#ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '#ui/collapsible'
import { Tooltip, TooltipContent, TooltipTrigger } from '#ui/tooltip'
import { cancelMangaRunAtom } from '../manga'
import { formatAbout, pagesFinished, pagesToTranslate, workDone } from '../utils/queueTime'
import { folderName } from '../utils/runText'
import { MangaCover } from './MangaCover'
import { currentStep, PageLines } from './PageLines'

function CancelButton({ runId }: { readonly runId: string }) {
  const cancel = useAtomSet(cancelMangaRunAtom)

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            aria-label="Cancel this folder"
            className="rounded-full text-muted-foreground"
            onClick={() => cancel({ payload: { runId } })}
          />
        }
      >
        <XIcon />
      </TooltipTrigger>
      <TooltipContent>Cancel this folder. Pages already translated stay.</TooltipContent>
    </Tooltip>
  )
}

export function RunningFolder({
  run,
  perPage,
}: {
  readonly run: MangaRun
  readonly perPage: number | undefined
}) {
  const todo = pagesToTranslate(run)
  const worked = workDone(run)
  const percent = todo === 0 ? 0 : Math.round((worked / todo) * 100)
  const count = `${pagesFinished(run)} of ${todo} pages`
  const pages = run.recentPages ?? []

  return (
    <Collapsible className="flex items-start gap-4 rounded-[18px] bg-foreground/5 py-3.5 pr-2 pl-3.5">
      <MangaCover cover={run.cover} className="h-[73px] w-[52px] rounded-[9px]" />
      <div className="min-w-0 flex-1 pt-1">
        <div className="flex items-center gap-3">
          <span className="min-w-0 flex-1 truncate font-medium" title={run.folder}>
            {folderName(run.folder)}
          </span>
          <span className="text-[12.5px] whitespace-nowrap text-muted-foreground tabular-nums">
            {perPage === undefined
              ? count
              : `${count} · ${formatAbout(perPage * (todo - worked))} left`}
          </span>
        </div>
        <div
          role="progressbar"
          aria-label="Pages translated"
          aria-valuenow={percent}
          className="my-2 h-1.5 overflow-hidden rounded-full bg-foreground/12"
        >
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-500"
            style={{ width: `${percent}%` }}
          />
        </div>
        <div className="flex items-center gap-3 text-[12.5px] text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{currentStep(run)}</span>
          {pages.length === 0 ? null : (
            <CollapsibleTrigger
              render={
                <Button
                  variant="link"
                  className="group h-auto gap-1.5 p-0 text-[12.5px] font-normal text-muted-foreground"
                />
              }
            >
              Show pages
              <CaretDownIcon className="size-3.5 transition-transform group-data-panel-open:rotate-180" />
            </CollapsibleTrigger>
          )}
        </div>
        <CollapsibleContent>
          <PageLines pages={pages} />
        </CollapsibleContent>
      </div>
      <div className="mt-5">
        <CancelButton runId={run.id} />
      </div>
    </Collapsible>
  )
}
