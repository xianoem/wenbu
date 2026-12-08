import { describe, expect, it } from '@effect/vitest'
import { checkRows } from './chapterRows'

const row = (key: number, from: string, to: string, name = '') => ({ key, from, to, name })

describe('checkRows', () => {
  it('turns finished rows into chapters and counts their pages', () => {
    const check = checkRows([row(1, '45', '72', ' Summer Rain '), row(2, '130', '155')], 530)

    expect(check.chapters).toEqual([
      { from: 45, to: 72, name: 'Summer Rain' },
      { from: 130, to: 155 },
    ])

    expect(check.pages).toBe(54)
    expect(check.ready).toBe(true)
    expect(check.issues.size).toBe(0)
  })

  it('waits for half-filled rows without calling them wrong', () => {
    const check = checkRows([row(1, '45', '72'), row(2, '301', '')], 530)

    expect(check.chapters).toEqual([{ from: 45, to: 72 }])
    expect(check.ready).toBe(false)
    expect(check.issues.size).toBe(0)
  })

  it('ties each problem to the row the user typed it in', () => {
    const check = checkRows(
      [
        row(1, '1', '10'),
        row(2, '', ''),
        row(3, '5', '12'),
        row(4, '4a', '9'),
        row(5, '500', '560'),
      ],
      530,
    )

    expect(Object.fromEntries(check.issues)).toEqual({
      3: 'This chapter shares pages with “Pages 1–10”.',
      4: 'Use page numbers only.',
      5: 'This gallery ends at page 530.',
    })

    expect(check.ready).toBe(false)
  })

  it('is not ready without any chapter', () => {
    expect(checkRows([], 530).ready).toBe(false)
  })
})
