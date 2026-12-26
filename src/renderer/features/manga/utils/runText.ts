import type { MangaRunStatus, PageProblem } from '#contract/Manga'

export const folderName = (folder: string) =>
  folder.split(/[\\/]/).findLast((part) => part !== '') ?? folder

const comparable = (folder: string) =>
  `${folder.replaceAll('/', '\\').replace(/\\+$/, '')}\\`.toLowerCase()

export const isInside = (folder: string, roots: ReadonlyArray<string>) =>
  roots.some((root) => comparable(folder).startsWith(comparable(root)))

const reason = (message: string) =>
  /TransportError|network error/i.test(message) ? 'no connection' : message

export const failedPages = (failed: number, problems: ReadonlyArray<PageProblem>) => {
  const count = failed === 1 ? '1 page failed' : `${failed} pages failed`
  const first = problems[0]

  return first === undefined ? count : `${count}: ${reason(first.message)}`
}

export const retryLabel = (status: MangaRunStatus, failed: number) => {
  if (status === 'translated' || status === 'running') {
    return undefined
  }

  if (status === 'cancelled') {
    return 'Continue'
  }

  if (status === 'failed' || failed === 0) {
    return 'Retry'
  }

  return failed === 1 ? 'Retry page' : `Retry ${failed} pages`
}
