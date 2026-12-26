import type { MangaQueue, QueuedFolder } from '#contract/Manga'

export const emptyQueue: MangaQueue = { folders: [], held: false, finished: 0 }

const without = (queue: MangaQueue, id: string): MangaQueue => ({
  ...queue,
  folders: queue.folders.filter((queued) => queued.id !== id),
})

/** Holding says when the next folder may start, so a queue without folders is never held. */
const settled = (queue: MangaQueue): MangaQueue =>
  queue.folders.length === 0 ? { ...emptyQueue, finished: queue.finished } : queue

/** A queue left from the last time Wenbu ran waits until the user goes on with it. */
export const reopened = (queue: MangaQueue): MangaQueue =>
  queue.folders.length === 0 ? emptyQueue : { folders: queue.folders, held: true, finished: 0 }

export const added = (queue: MangaQueue, folder: QueuedFolder): MangaQueue => ({
  ...queue,
  folders: [...queue.folders, folder],
})

export const removed = (queue: MangaQueue, id: string) => settled(without(queue, id))

export const moved = (queue: MangaQueue, id: string, to: number): MangaQueue => {
  const folder = queue.folders.find((queued) => queued.id === id)

  return folder === undefined
    ? queue
    : { ...queue, folders: without(queue, id).folders.toSpliced(Math.max(0, to), 0, folder) }
}

export const held = (
  { folders, finished }: MangaQueue,
  hold: boolean,
  problem?: MangaQueue['problem'],
): MangaQueue =>
  settled({ folders, finished, held: hold, ...(problem === undefined ? {} : { problem }) })

/** Takes a folder out to translate it, unless the user removed it or held the queue meanwhile. */
export const taken = (queue: MangaQueue, id: string): readonly [boolean, MangaQueue] =>
  queue.held || !queue.folders.some((queued) => queued.id === id)
    ? [false, queue]
    : [true, removed(queue, id)]

export const finishedOne = (queue: MangaQueue): MangaQueue =>
  queue.folders.length === 0 ? emptyQueue : { ...queue, finished: queue.finished + 1 }
