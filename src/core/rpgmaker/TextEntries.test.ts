import { describe, expect, it } from '@effect/vitest'
import { defaultTranslationSettings } from '#contract/GameTranslation'
import { prepareEntries } from './TextEntries'

describe('prepareEntries', () => {
  it('leaves out dividers drawn with kana marks, but not words that hold them', () => {
    const prepared = prepareEntries(
      ['ーーー', 'ーーーー-----', '・・・', 'エマー'].map((value, index) => ({
        file: 'Map001.json',
        pointer: `/${index}`,
        context: 'Map001.json -> Show Text',
        value,
        coverage: ['messages'],
      })),
      defaultTranslationSettings,
    )

    expect(prepared.entries.map((entry) => entry.src)).toEqual(['エマー'])
    expect(prepared.skipped.get('punctuation')).toBe(3)
  })
})
