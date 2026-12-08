import { describe, expect, it } from '@effect/vitest'
import { chapterIssues, chapterName } from './Downloads'

describe('chapterName', () => {
  it('uses the name the user gave, or the page range', () => {
    expect(chapterName({ from: 45, to: 72, name: ' Summer Rain ' })).toBe('Summer Rain')
    expect(chapterName({ from: 130, to: 155, name: '  ' })).toBe('Pages 130–155')
    expect(chapterName({ from: 3, to: 3 })).toBe('Pages 3–3')
  })
})

describe('chapterIssues', () => {
  it('accepts chapters in any order', () => {
    expect(
      chapterIssues(
        [
          { from: 301, to: 330 },
          { from: 45, to: 72, name: 'Summer Rain' },
        ],
        530,
      ),
    ).toEqual([])
  })

  it('names the chapter that is wrong and why', () => {
    expect(
      chapterIssues(
        [
          { from: 0, to: 4 },
          { from: 20, to: 10 },
          { from: 301, to: 560 },
          { from: 40, to: 50 },
          { from: 45, to: 60 },
          { from: 70, to: 80, name: 'Rain' },
          { from: 90, to: 95, name: 'rain' },
        ],
        530,
      ),
    ).toEqual([
      { index: 0, message: 'Start at page 1 or later.' },
      { index: 1, message: 'This chapter ends before it starts.' },
      { index: 2, message: 'This gallery ends at page 530.' },
      { index: 4, message: 'This chapter shares pages with “Pages 40–50”.' },
      { index: 6, message: 'Another chapter has this name.' },
    ])
  })

  it('skips the page count check while the count is unknown', () => {
    expect(chapterIssues([{ from: 301, to: 560 }], undefined)).toEqual([])
  })
})
