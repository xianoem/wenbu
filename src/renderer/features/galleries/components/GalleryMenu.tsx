import { useAtomValue } from '@effect/atom-react'
import { DotsThreeIcon, TranslateIcon, TrashIcon } from '@phosphor-icons/react'
import { AsyncResult } from 'effect/reactivity'
import { useState } from 'react'
import type { OpenedGallery } from '#contract/Galleries'
import { Button } from '#ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '#ui/dropdown-menu'
import { mangaQueueAtom, mangaRunsAtom } from '../../manga/manga'
import { DeleteGalleryDialog } from './DeleteGalleryDialog'
import { RetranslateDialog } from './RetranslateDialog'

const useInQueue = (folder: string) => {
  const queue = useAtomValue(mangaQueueAtom)
  const runs = useAtomValue(mangaRunsAtom)

  return (
    (AsyncResult.isSuccess(queue) &&
      queue.value.folders.some((queued) => queued.folder === folder)) ||
    (AsyncResult.isSuccess(runs) &&
      runs.value.some((run) => run.status === 'running' && run.folder === folder))
  )
}

export function GalleryMenu({
  gallery,
  onDelete,
}: {
  readonly gallery: OpenedGallery
  readonly onDelete: () => Promise<string | undefined>
}) {
  const [asking, setAsking] = useState<'retranslate' | 'delete' | undefined>(undefined)
  const inQueue = useInQueue(gallery.folder)
  const close = () => setAsking(undefined)

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="secondary"
              size="icon"
              aria-label="More"
              className="size-9 rounded-full"
            />
          }
        >
          <DotsThreeIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-48">
          <DropdownMenuItem
            disabled={inQueue || gallery.original.length === 0}
            onClick={() => setAsking('retranslate')}
          >
            <TranslateIcon />
            {inQueue ? 'In the manga queue' : 'Retranslate'}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onClick={() => setAsking('delete')}>
            <TrashIcon />
            Delete gallery
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {asking === 'retranslate' ? <RetranslateDialog gallery={gallery} onClose={close} /> : null}
      {asking === 'delete' ? (
        <DeleteGalleryDialog gallery={gallery} onDelete={onDelete} onClose={close} />
      ) : null}
    </>
  )
}
