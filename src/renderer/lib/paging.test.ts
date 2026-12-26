import { describe, expect, it } from '@effect/vitest'
import { pageOf } from './paging'

describe('pageOf', () => {
  const items = Array.from({ length: 21 }, (_, at) => at)

  it('cuts a list into pages', () => {
    expect(pageOf(items, 0, 10)).toEqual({
      current: 0,
      last: 2,
      start: 0,
      shown: items.slice(0, 10),
    })

    expect(pageOf(items, 2, 10)).toEqual({ current: 2, last: 2, start: 20, shown: [20] })
  })

  it('shows the last page when the page asked for is gone', () => {
    expect(pageOf(items.slice(0, 20), 2, 10).current).toBe(1)
    expect(pageOf([], 1, 10)).toEqual({ current: 0, last: 0, start: 0, shown: [] })
  })
})
