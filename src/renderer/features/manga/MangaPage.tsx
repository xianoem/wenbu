import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { DotsThreeIcon, FolderPlusIcon, PlusIcon } from '@phosphor-icons/react'
import { cn } from 'cn'
import { DateTime, Exit } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type DragEvent, useState } from 'react'
import type { MangaQueue, RefusedFolder } from '#contract/Manga'
import { formErrorOf } from '#lib/forms'
import { mangaEditorAtom } from '#lib/navigation'
import { pageOf } from '#lib/paging'
import { Button } from '#ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '#ui/dropdown-menu'
import { Pager } from '#ui/pager'
import { rootsAtom } from '../galleries/galleries'
import { HistoryRow } from './components/HistoryRow'
import { QueueCard } from './components/QueueCard'
import { SetupLine } from './components/SetupLine'
import {
  addMangaFoldersAtom,
  mangaQueueAtom,
  mangaRunsAtom,
  mangaRuntimeAtom,
  retryMangaRunAtom,
} from './manga'
import { secondsPerPage } from './utils/queueTime'
import { folderName, isInside } from './utils/runText'

const historyPageSize = 10

const noQueue: MangaQueue = { folders: [], held: false, finished: 0 }

const carriesFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files')

function MoreMenu() {
  const openEditor = useAtomSet(mangaEditorAtom)

  const translateByHand = async () => {
    const folder = await window.wenbu.chooseFolder()

    if (folder !== undefined) {
      openEditor(folder)
    }
  }

  return (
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
        <DropdownMenuItem onClick={() => void translateByHand()}>
          Translate a folder by hand
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function DropStrip({ dragging }: { readonly dragging: boolean }) {
  return (
    <div
      className={cn(
        'flex items-center justify-center gap-4 rounded-3xl border-[1.5px] border-dashed p-[30px] text-muted-foreground transition-colors',
        dragging && 'border-ring bg-muted',
      )}
    >
      <FolderPlusIcon className="size-6" />
      <div>
        <p className="font-medium text-foreground">Drop one or more folders of pages</p>
        <p className="text-[12.5px]">Each folder joins the queue and translates in order.</p>
      </div>
    </div>
  )
}

export function MangaPage() {
  const runsResult = useAtomValue(mangaRunsAtom)
  const queueResult = useAtomValue(mangaQueueAtom)
  const rootsResult = useAtomValue(rootsAtom)
  const runtimeResult = useAtomValue(mangaRuntimeAtom)
  const add = useAtomSet(addMangaFoldersAtom, { mode: 'promiseExit' })
  const retry = useAtomSet(retryMangaRunAtom, { mode: 'promiseExit' })
  const [dragging, setDragging] = useState(false)
  const [page, setPage] = useState(0)
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [refused, setRefused] = useState<ReadonlyArray<RefusedFolder>>([])

  const runs = AsyncResult.isSuccess(runsResult) ? runsResult.value : []
  const queue = AsyncResult.isSuccess(queueResult) ? queueResult.value : noQueue
  const runtime = AsyncResult.isSuccess(runtimeResult) ? runtimeResult.value : undefined
  const roots = AsyncResult.isSuccess(rootsResult) ? rootsResult.value : []
  const rootPaths = roots.map((root) => root.path)
  const active = runs.find((run) => run.status === 'running')
  const history = runs.filter((run) => run.status !== 'running')
  const { current, last, start, shown } = pageOf(history, page, historyPageSize)
  const perPage = secondsPerPage(runs, DateTime.formatIso(DateTime.nowUnsafe()))

  const canRetry = (runId: string, folder: string) =>
    runs.find((run) => run.folder === folder)?.id === runId &&
    !queue.folders.some((queued) => queued.folder === folder)

  const addFolders = async (folders: ReadonlyArray<string>) => {
    if (folders.length === 0) {
      return
    }

    setAdding(true)
    setError(undefined)
    setRefused([])

    const exit = await add({ payload: { folders } })

    setAdding(false)
    setError(formErrorOf(exit)?.message)
    setRefused(Exit.isSuccess(exit) ? exit.value : [])
  }

  const retryRun = async (runId: string) => {
    setRefused([])
    setError(formErrorOf(await retry({ payload: { runId } }))?.message)
  }

  const drop = (event: DragEvent) => {
    setDragging(false)

    if (carriesFiles(event)) {
      event.preventDefault()
      void addFolders([...event.dataTransfer.files].map((file) => window.wenbu.pathForFile(file)))
    }
  }

  return (
    <div
      className="mx-auto flex w-full max-w-[840px] flex-1 flex-col"
      onDragOver={(event) => {
        if (carriesFiles(event)) {
          event.preventDefault()
          setDragging(true)
        }
      }}
      onDragLeave={(event) => {
        const { relatedTarget } = event

        if (!(relatedTarget instanceof Node && event.currentTarget.contains(relatedTarget))) {
          setDragging(false)
        }
      }}
      onDrop={drop}
    >
      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1">
          <h1 className="text-[28px] font-semibold tracking-tight">Manga</h1>
          <SetupLine runtime={runtime} />
        </div>
        <Button
          className="rounded-full pr-4 pl-3"
          disabled={adding || runtime?.status === 'not-installed'}
          onClick={() => void window.wenbu.chooseFolders().then(addFolders)}
        >
          <PlusIcon />
          {adding ? 'Adding…' : 'Add folders'}
        </Button>
        <MoreMenu />
      </div>
      <div className="mt-[22px]">
        {active === undefined && queue.folders.length === 0 ? (
          <DropStrip dragging={dragging} />
        ) : (
          <QueueCard run={active} queue={queue} perPage={perPage} dragging={dragging} />
        )}
      </div>
      {error === undefined && refused.length === 0 ? null : (
        <div
          role="alert"
          className="mt-3 flex flex-col gap-0.5 px-3.5 text-[13px] text-destructive"
        >
          {error === undefined ? null : <p>{error}</p>}
          {refused.map(({ folder, message }) => (
            <p key={`${folder}-${message}`} title={folder}>
              {folderName(folder)}: {message}
            </p>
          ))}
        </div>
      )}
      {history.length === 0 ? null : (
        <section className="mt-6 flex flex-col">
          <h2 className="mb-1.5 text-base font-medium">History</h2>
          <div className="flex flex-col divide-y">
            {shown.map((run) => (
              <HistoryRow
                key={run.id}
                run={run}
                readable={isInside(run.folder, rootPaths)}
                onRetry={canRetry(run.id, run.folder) ? () => void retryRun(run.id) : undefined}
              />
            ))}
          </div>
          <div className="mt-3 flex justify-end">
            <Pager
              current={current}
              last={last}
              start={start}
              shown={shown.length}
              total={history.length}
              onChange={setPage}
            />
          </div>
        </section>
      )}
    </div>
  )
}
