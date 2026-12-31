import { DateTime } from 'effect'
import type { MangaQueue, MangaRun } from '#contract/Manga'

/** Fewer pages than this say more about loading the models than about the pace. */
const pagesForPace = 3

export const secondsBetween = (from: string, to: string) =>
  (DateTime.toEpochMillis(DateTime.makeUnsafe(to)) -
    DateTime.toEpochMillis(DateTime.makeUnsafe(from))) /
  1000

export const pagesToTranslate = (run: MangaRun) => run.pages.total - run.pages.skipped

export const pagesFinished = (run: MangaRun) => run.pages.done + run.pages.failed

/** The parts of a page's time that have passed once it is read, and once it is cleaned too. */
const readPart = 0.4
const cleanedPart = 0.9

/** The finished pages, with what is done of the pages in progress. */
export const workDone = (run: MangaRun) => {
  const { read = 0, cleaned = 0 } = run.status === 'running' ? run.pages : {}

  return pagesFinished(run) + (read - cleaned) * readPart + cleaned * cleanedPart
}

const pace = (run: MangaRun, at: string) => {
  const finished = workDone(run)

  if (finished < pagesForPace) {
    return undefined
  }

  const seconds = run.status === 'running' ? secondsBetween(run.startedAt, at) : run.seconds

  return seconds === undefined ? undefined : seconds / finished
}

/** `runs` are newest first, so the folder in progress decides once it can. */
export const secondsPerPage = (runs: ReadonlyArray<MangaRun>, at: string) =>
  runs.map((run) => pace(run, at)).find((seconds) => seconds !== undefined)

export const queueProgress = (run: MangaRun | undefined, queue: MangaQueue) => {
  const current = run === undefined ? 0 : pagesToTranslate(run) - workDone(run)

  return {
    position: queue.finished + 1,
    folders: queue.finished + (run === undefined ? 0 : 1) + queue.folders.length,
    pagesLeft: queue.folders.reduce((sum, queued) => sum + queued.pages.left, current),
  }
}

export const formatAbout = (seconds: number) => {
  if (seconds < 60) {
    return 'under 1 min'
  }

  const minutes = Math.ceil(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60

  if (hours === 0) {
    return `about ${minutes} min`
  }

  return rest === 0 ? `about ${hours} h` : `about ${hours} h ${rest} min`
}

export const formatDuration = (seconds: number) => {
  const whole = Math.max(0, Math.round(seconds))
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor((whole % 3600) / 60)

  if (hours > 0) {
    return `${hours}h ${minutes}m`
  }

  return minutes > 0 ? `${minutes}m ${whole % 60}s` : `${whole}s`
}
