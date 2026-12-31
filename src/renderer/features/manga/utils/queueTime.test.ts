import { describe, expect, it } from '@effect/vitest'
import { MangaRun } from '#contract/Manga'
import { formatAbout, queueProgress, secondsPerPage, workDone } from './queueTime'

const run = (change: Partial<MangaRun>) =>
  MangaRun.make({
    id: 'run',
    folder: 'D:\\Manga\\Paper Cranes',
    outputFolder: 'D:\\Manga\\Paper Cranes\\translated',
    status: 'translated',
    startedAt: '2026-12-26T10:00:00.000Z',
    presetName: 'Manga',
    targetLanguage: 'ENG',
    pages: { total: 40, done: 40, failed: 0, skipped: 0 },
    usage: { inputTokens: 0, outputTokens: 0 },
    problems: [],
    seconds: 80,
    ...change,
  })

const running = run({
  status: 'running',
  pages: { total: 60, done: 9, failed: 1, skipped: 10 },
})

const at = '2026-12-26T10:00:30.000Z'

describe('queueTime', () => {
  it('uses the pace of the folder in progress once it has a few pages', () => {
    expect(secondsPerPage([running, run({})], at)).toBe(3)
  })

  it('uses the last finished folder before that, and nothing when there is none', () => {
    const early = run({ ...running, pages: { total: 60, done: 1, failed: 0, skipped: 0 } })

    expect(secondsPerPage([early, run({})], at)).toBe(2)
    expect(secondsPerPage([early], at)).toBeUndefined()
  })

  it('counts the pages left in the folder in progress and in the waiting ones', () => {
    const queue = {
      folders: [{ id: 'a', folder: 'a', pages: { total: 30, left: 20 } }],
      held: false,
      finished: 2,
    }

    expect(queueProgress(running, queue)).toEqual({ position: 3, folders: 4, pagesLeft: 60 })
    expect(queueProgress(undefined, queue)).toEqual({ position: 3, folders: 3, pagesLeft: 20 })
  })

  it('counts what is done of the pages in progress', () => {
    const pages = { total: 60, done: 0, failed: 0, skipped: 10, read: 20, cleaned: 4 }
    const reading = run({ status: 'running', pages })

    expect(workDone(reading)).toBe(10)
    expect(secondsPerPage([reading], at)).toBe(3)
    expect(queueProgress(reading, { folders: [], held: false, finished: 0 }).pagesLeft).toBe(40)
    expect(workDone(run({ status: 'running', pages: { ...pages, cleaned: undefined } }))).toBe(8)
    expect(workDone(run({ status: 'cancelled', pages }))).toBe(0)
  })

  it('rounds times up so they never promise too much', () => {
    expect(formatAbout(20)).toBe('under 1 min')
    expect(formatAbout(61)).toBe('about 2 min')
    expect(formatAbout(3600)).toBe('about 1 h')
    expect(formatAbout(4800)).toBe('about 1 h 20 min')
  })
})
