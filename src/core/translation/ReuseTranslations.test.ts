import { describe, expect, it } from '@effect/vitest'
import { reuseFinished } from './ReuseTranslations'

const text = 'Map001.json -> events[1] pages[0] -> Show Text'

const choice = 'Map001.json -> events[1] pages[0] -> Show Choices[0]'

const item = (id: string, src: string, context = text) => ({ id, src, context, entryIds: [id] })

const done = (
  entryId: string,
  src: string,
  translated: string,
  context = text,
  edited = false,
) => ({
  entryId,
  src,
  context,
  text: translated,
  edited,
})

describe('reuseFinished', () => {
  it('fills every place of a repeated text and sends the rest', () => {
    const repeated = { ...item('b', 'はい'), entryIds: ['b', 'c'] }
    const fresh = item('d', 'いいえ')

    expect(reuseFinished([repeated, fresh], [done('a', 'はい', 'Yes')])).toEqual({
      reused: [
        { entryId: 'b', text: 'Yes' },
        { entryId: 'c', text: 'Yes' },
      ],
      remaining: [fresh],
    })
  })

  it('does not use a choice for dialogue, or one speaker for another', () => {
    const line = item('b', 'はい')
    const speakers = new Map([['a', 'Lina']])

    expect(reuseFinished([line], [done('a', 'はい', 'Yes', choice)]).remaining).toEqual([line])

    expect(
      reuseFinished([line], [done('a', 'はい', 'Yep')], (id) => speakers.get(id)).remaining,
    ).toEqual([line])
  })

  it('goes by the speaker of the places still waiting', () => {
    const line = { ...item('a', 'はい'), entryIds: ['b'] }

    const speakers = new Map([
      ['a', 'Lina'],
      ['b', 'Kai'],
    ])

    expect(
      reuseFinished([line], [done('a', 'はい', 'Yep')], (id) => speakers.get(id)).remaining,
    ).toEqual([line])
  })

  it('prefers the user’s wording, then the most common one', () => {
    const line = item('z', '鈴木')

    const model = [
      done('a', '鈴木', 'Suzki'),
      done('b', '鈴木', 'Suzuki'),
      done('c', '鈴木', 'Suzuki'),
    ]

    expect(reuseFinished([line], model).reused).toEqual([{ entryId: 'z', text: 'Suzuki' }])

    expect(
      reuseFinished([line], [...model, done('d', '鈴木', 'Ms. Suzuki', text, true)]).reused,
    ).toEqual([{ entryId: 'z', text: 'Ms. Suzuki' }])
  })
})
