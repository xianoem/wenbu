import { useAtomSet } from '@effect/atom-react'
import { DotsSixVerticalIcon, XIcon } from '@phosphor-icons/react'
import { cn } from 'cn'
import { type KeyboardEvent, useState } from 'react'
import type { QueuedFolder } from '#contract/Manga'
import { Button } from '#ui/button'
import { moveQueuedFolderAtom, removeQueuedFolderAtom } from '../manga'
import { formatAbout } from '../utils/queueTime'
import { folderName } from '../utils/runText'
import { MangaCover } from './MangaCover'

const pageCount = ({ total, left }: QueuedFolder['pages']) => {
  if (left < total) {
    return `${left} of ${total} pages`
  }

  return total === 1 ? '1 page' : `${total} pages`
}

const steps: Partial<Record<string, number>> = { ArrowUp: -1, ArrowDown: 1 }

export function WaitingFolders({
  folders,
  perPage,
}: {
  readonly folders: ReadonlyArray<QueuedFolder>
  readonly perPage: number | undefined
}) {
  const move = useAtomSet(moveQueuedFolderAtom)
  const remove = useAtomSet(removeQueuedFolderAtom)
  const [dragged, setDragged] = useState<string | undefined>(undefined)
  const [target, setTarget] = useState<number | undefined>(undefined)
  const from = folders.findIndex((queued) => queued.id === dragged)

  const endDrag = () => {
    setDragged(undefined)
    setTarget(undefined)
  }

  const drop = () => {
    if (dragged !== undefined && target !== undefined) {
      move({ payload: { queuedId: dragged, to: target } })
    }

    endDrag()
  }

  const moveWithKeys = (event: KeyboardEvent, queuedId: string, at: number) => {
    const step = steps[event.key]

    if (step !== undefined) {
      event.preventDefault()
      move({ payload: { queuedId, to: Math.max(0, at + step) } })
    }
  }

  return (
    <div className="flex flex-col py-1">
      {folders.map((queued, at) => {
        const name = folderName(queued.folder)
        const isTarget = dragged !== undefined && target === at && from !== at

        return (
          <div
            key={queued.id}
            draggable
            onDragStart={(event) => {
              event.dataTransfer.effectAllowed = 'move'
              setDragged(queued.id)
            }}
            onDragEnter={() => setTarget(at)}
            onDragOver={(event) => {
              if (dragged !== undefined) {
                event.preventDefault()
              }
            }}
            onDrop={drop}
            onDragEnd={endDrag}
            className={cn(
              'relative flex items-center gap-3 rounded-xl py-[5px] pr-2 pl-1',
              dragged === queued.id && 'opacity-40',
              isTarget &&
                'before:absolute before:inset-x-2 before:h-0.5 before:rounded-full before:bg-info',
              isTarget && (from < at ? 'before:-bottom-px' : 'before:-top-px'),
            )}
          >
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Move ${name}. Use the up and down arrow keys.`}
              className="-mr-1.5 cursor-grab! text-muted-foreground"
              onKeyDown={(event) => moveWithKeys(event, queued.id, at)}
            >
              <DotsSixVerticalIcon />
            </Button>
            <MangaCover cover={queued.cover} className="h-[38px] w-7 rounded-md" />
            <span className="min-w-0 flex-1 truncate font-medium" title={queued.folder}>
              {name}
            </span>
            <span className="text-[12.5px] whitespace-nowrap text-muted-foreground tabular-nums">
              {pageCount(queued.pages)}
            </span>
            {perPage === undefined ? null : (
              <span className="min-w-[74px] text-right text-[12.5px] whitespace-nowrap text-muted-foreground tabular-nums">
                {formatAbout(perPage * queued.pages.left)}
              </span>
            )}
            <Button
              variant="ghost"
              size="icon"
              aria-label={`Remove ${name} from the queue`}
              className="rounded-full text-muted-foreground"
              onClick={() => remove({ payload: { queuedId: queued.id } })}
            >
              <XIcon />
            </Button>
          </div>
        )
      })}
    </div>
  )
}
