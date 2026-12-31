import { describe, expect, it } from '@effect/vitest'
import { lineProblem } from './LineChecks'
import type { CastMember } from './MangaPrompt'

const cast: ReadonlyArray<CastMember> = [
  { code: 'A', sources: ['蓮'], name: 'Ren', pronoun: 'he', role: '' },
  { code: 'B', sources: ['佐伯', '部長'], name: 'Saeki', pronoun: 'she', role: '' },
  { code: 'C', sources: ['葵'], name: 'Aoi', pronoun: 'she', role: '' },
]

const problem = (
  source: string,
  translation: string,
  change: {
    cast?: ReadonlyArray<CastMember>
    language?: string
    speaker?: string
    before?: { source: string; translation: string }
    after?: { source: string; translation: string }
  } = {},
) =>
  lineProblem(
    {
      source,
      translation,
      speaker: change.speaker,
      before: change.before,
      after: change.after,
    },
    change.cast ?? cast,
    change.language ?? 'English',
  )

describe('lineProblem', () => {
  it('finds a pronoun that does not fit the person the line names', () => {
    expect(problem('部長まだ怒ってるかな', 'Is he still mad?')).toBe('Saeki is "she".')
    expect(problem('部長まだ怒ってるかな', 'Is she still mad?')).toBeUndefined()
  })

  it('leaves a line alone that also names someone the pronoun fits', () => {
    expect(problem('葵は蓮が好きらしい', 'Apparently she likes him.')).toBeUndefined()
    expect(problem('葵は蓮が好きらしい', 'Aoi likes him, apparently.')).toBeUndefined()
  })

  it('leaves a line alone that is said to the person it names', () => {
    expect(
      problem('佐伯さん色々教えてあげてね', 'Saeki, please show him the ropes.'),
    ).toBeUndefined()
  })

  it('leaves a line alone whose speaker is the one named', () => {
    expect(problem('葵だよ、彼は？', "It's Aoi. Where is he?", { speaker: 'C' })).toBeUndefined()
  })

  it('knows that a relative is named by whose relative it is', () => {
    expect(problem('亡くなった葵です', 'is his late wife.')).toBeUndefined()
    expect(problem('亡くなった葵です', 'is his wife, who passed away.')).toBeUndefined()
    expect(problem('蓮のことだよ', 'That is her big brother.')).toBeUndefined()
    expect(problem('亡くなった葵です', 'is his wife, and he passed away.')).toBe('Aoi is "she".')
    expect(problem('部長の鞄だ', "That's his bag.")).toBe('Saeki is "she".')
  })

  it('finds a pronoun nobody in the cast uses', () => {
    const women = cast.filter((member) => member.pronoun === 'she')

    expect(problem('また残業だって', 'He gave me overtime again.', { cast: women })).toBe(
      'Nobody in the cast is "he".',
    )

    expect(problem('また残業だって', 'He gave me overtime again.')).toBeUndefined()

    expect(
      problem('また残業だって', 'He gave me overtime again.', {
        cast: [...women, { code: 'D', sources: ['客'], name: 'Guest', pronoun: 'they', role: '' }],
      }),
    ).toBeUndefined()
  })

  it('finds a name spelled another way', () => {
    expect(problem('佐伯に捕まってさ', 'I got caught by Saiki.')).toBe(
      'The name is spelled "Saeki".',
    )

    expect(problem('佐伯に捕まってさ', 'I got caught by Saeki.')).toBeUndefined()
    expect(problem('葵、来てくれたんだ', 'You came!')).toBeUndefined()
  })

  it('accepts a role for a name at the start of a sentence', () => {
    const boss: CastMember = {
      code: 'D',
      sources: ['社長'],
      name: 'the boss',
      pronoun: 'she',
      role: '',
    }

    expect(problem('社長、落ち着いて', 'Boss, calm down.', { cast: [boss] })).toBeUndefined()
  })

  it('does not take a word for "you" or "that person" for a name', () => {
    const called: ReadonlyArray<CastMember> = [
      { code: 'A', sources: ['蓮'], name: 'Ren', pronoun: 'he', role: '' },
      { code: 'C', sources: ['葵', 'あんた', 'あの子'], name: 'Aoi', pronoun: 'she', role: '' },
    ]

    expect(
      problem('あんたに鍵を預けたいって', 'He wants to leave you a key.', { cast: called }),
    ).toBe(undefined)

    expect(problem('あの子が来たよ', 'He is here.', { cast: called })).toBeUndefined()
    expect(problem('葵が来たよ', 'He is here.', { cast: called })).toBe('Aoi is "she".')
  })

  it('finds a sentence that lost its subject', () => {
    const dropped = 'The subject is missing.'

    expect(problem('先週から実家にいるらしい', 'Apparently has been home since last week.')).toBe(
      dropped,
    )

    expect(problem('帰ってきたの？', 'Eh, came back?')).toBe(dropped)
    expect(problem('元気そうだった', 'Looked just as healthy as ever.')).toBe(dropped)
    expect(problem('そうだったの？', 'Was it?')).toBeUndefined()
    expect(problem('元気そう', 'Looks fine to me.')).toBeUndefined()
  })

  it('knows that a sentence may trade words between its lines', () => {
    const after = { source: '蓮は来ないって', translation: 'that is what Aoi said.' }

    expect(problem('葵が言ってた', "He isn't coming,", { after })).toBeUndefined()
    expect(problem('葵が言ってた', "He isn't coming,")).toBe('Aoi is "she".')

    const named = { source: '来ないって', translation: 'that is what Aoi said.' }

    expect(problem('葵が言ってた', "He isn't coming,", { after: named })).toBeUndefined()
  })

  it('looks for a subject only where a sentence starts', () => {
    const before = { source: 'あの店は', translation: 'The shop on the corner' }

    expect(problem('ずっと閉まってた', 'has been closed for ages.', { before })).toBeUndefined()

    expect(
      problem('ずっと閉まってた', 'Has been closed for ages.', {
        before: { source: 'あの店か', translation: 'Oh, that shop.' },
      }),
    ).toBe('The subject is missing.')
  })

  it('finds Japanese left in the translation', () => {
    expect(problem('ドキドキ', 'ドキドキ', { language: 'German' })).toBe('It is not translated.')
    expect(problem('ドキドキ', 'ドキドキ', { language: 'Japanese' })).toBeUndefined()
  })

  it('checks pronouns only in English', () => {
    expect(problem('部長まだ怒ってるかな', 'Is he er nog?', { language: 'Dutch' })).toBeUndefined()
  })
})
