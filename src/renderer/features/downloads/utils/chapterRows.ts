import { type Chapter, chapterIssues, chapterPages } from '#contract/Downloads'

export interface ChapterRow {
  readonly key: number
  readonly from: string
  readonly to: string
  readonly name: string
}

export interface RowCheck {
  readonly chapters: ReadonlyArray<Chapter>
  readonly spans: ReadonlyArray<{ readonly key: number; readonly chapter: Chapter }>
  readonly issues: ReadonlyMap<number, string>
  readonly pages: number
  readonly ready: boolean
}

const pageOf = (text: string) => (/^\d+$/.test(text.trim()) ? Number(text.trim()) : undefined)

const chapterOf = (row: ChapterRow, from: number, to: number): Chapter => {
  const name = row.name.trim()

  return name === '' ? { from, to } : { from, to, name }
}

/** Half-filled rows are not wrong yet; they only keep the download from starting. */
export const checkRows = (rows: ReadonlyArray<ChapterRow>, total: number): RowCheck => {
  const issues = new Map<number, string>()
  const complete: Array<{ readonly key: number; readonly chapter: Chapter }> = []

  for (const row of rows) {
    const from = pageOf(row.from)
    const to = pageOf(row.to)
    const typed = [row.from, row.to].filter((text) => text.trim() !== '')

    if (typed.some((text) => pageOf(text) === undefined)) {
      issues.set(row.key, 'Use page numbers only.')
    } else if (from !== undefined && to !== undefined) {
      complete.push({ key: row.key, chapter: chapterOf(row, from, to) })
    }
  }

  const chapters = complete.map((entry) => entry.chapter)

  for (const issue of chapterIssues(chapters, total)) {
    const entry = complete[issue.index]

    if (entry !== undefined) {
      issues.set(entry.key, issue.message)
    }
  }

  return {
    chapters,
    spans: complete,
    issues,
    pages: chapters.reduce((sum, chapter) => sum + chapterPages(chapter), 0),
    ready: rows.length > 0 && complete.length === rows.length && issues.size === 0,
  }
}
