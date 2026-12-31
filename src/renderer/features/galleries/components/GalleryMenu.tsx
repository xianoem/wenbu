import { useAtomValue } from '@effect/atom-react'
import { DotsThreeIcon, TranslateIcon } from '@phosphor-icons/react'
import { AsyncResult } from 'effect/reactivity'
import { useState } from 'react'
import type { OpenedGallery } from '#contract/Galleries'
import { Button } from '#ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '#ui/dropdown-menu'
import { mangaQueueAtom, mangaRunsAtom } from '../../manga/manga'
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

export function GalleryMenu({ gallery }: { readonly gallery: OpenedGallery }) {
  const [asking, setAsking] = useState(false)
  const inQueue = useInQueue(gallery.folder)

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
            onClick={() => setAsking(true)}
          >
            <TranslateIcon />
            {inQueue ? 'In the manga queue' : 'Retranslate'}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {asking ? <RetranslateDialog gallery={gallery} onClose={() => setAsking(false)} /> : null}
    </>
  )
}
