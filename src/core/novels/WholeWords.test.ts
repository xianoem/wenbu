import { describe, expect, it } from '@effect/vitest'
import { replaceWholeWords } from './WholeWords'

describe('replaceWholeWords', () => {
  it('leaves the name alone inside other words', () => {
    expect(replaceWholeWords("Li's sword, Li! Lian and Ali", 'Li', 'Lee')).toBe(
      "Lee's sword, Lee! Lian and Ali",
    )

    expect(replaceWholeWords('Éli Li', 'li', 'x')).toBe('Éli Li')
  })

  it('finds names in scripts written without spaces', () => {
    expect(replaceWholeWords('我见李明了', '李明', '李鸣')).toBe('我见李鸣了')
    expect(replaceWholeWords('我见Li了', 'Li', 'Lee')).toBe('我见Lee了')
    expect(replaceWholeWords('리밍이 왔다', '리밍', '이명')).toBe('이명이 왔다')
  })

  it('takes punctuation in either name literally', () => {
    expect(replaceWholeWords('Mr. A (B) - C & D', 'A (B) - C', '$& $1')).toBe('Mr. $& $1 & D')
  })
})
