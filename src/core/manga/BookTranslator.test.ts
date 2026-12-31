import { describe, expect, it } from '@effect/vitest'
import { Effect, Result } from 'effect'
import { MangaError } from '#contract/Manga'
import { linesReply, wantedNumbers } from './__fixtures__/bookReply'
import {
  type BookOptions,
  type BookRequest,
  type PageText,
  requestLimits,
  translateBook,
  translateLonePage,
} from './BookTranslator'

const page = (index: number, texts: ReadonlyArray<string>): PageText => ({
  page: index,
  texts,
  panels: texts.map(() => 0),
  unsure: [],
})

const castRows = 'CAST\nA | 佐伯 | Saeki | she | boss\nLINES\n'

const translated = ({ prompt }: BookRequest) => castRows + linesReply(prompt)

const setup = (reply: (request: BookRequest, at: number) => string) => {
  const requests: Array<BookRequest> = []
  const answers = new Map<number, ReadonlyArray<string> | string>()

  const options: BookOptions = {
    language: 'English',
    attempts: 2,
    parallel: 2,
    limits: { linesPerRequest: 2, scriptTokens: 10_000 },
    ask: (request) =>
      Effect.sync(() => {
        requests.push(request)

        return reply(request, requests.length)
      }),
    answer: (index, result) =>
      Effect.sync(() => {
        answers.set(index, Result.isSuccess(result) ? result.success : result.failure.message)
      }),
  }

  return { requests, answers, options }
}

const lines = ['ただいま', 'おかえり']

describe('translateBook', () => {
  it.effect('translates every page with the whole script and the cast the first reply gave', () =>
    Effect.gen(function* () {
      const { requests, answers, options } = setup(translated)

      yield* translateBook(
        [page(0, lines), page(1, ['…！？', 'またか']), page(3, ['泣くな'])],
        options,
      )

      expect([...answers]).toEqual([
        [0, ['EN 1', 'EN 2']],
        [1, ['…！？', 'EN 3']],
        [3, ['EN 4']],
      ])

      expect(requests).toHaveLength(2)
      expect(requests[0]?.prompt).toContain('First write the cast')
      expect(requests[0]?.prompt).toContain('4 泣くな')
      expect(requests[1]?.prompt).toContain('A | 佐伯 | Saeki | she | boss')
      expect(requests[1]?.prompt).toContain('Translate lines 3-4.')
    }),
  )

  it.effect('keeps the mark for a shaky reading out of the bubble', () =>
    Effect.gen(function* () {
      const { answers, options } = setup(
        () => `${castRows}1 | A | Sunray Bank (?)\n2 | A | A genius (?), they say.`,
      )

      yield* translateBook(
        [{ ...page(0, ['サンレイ銀行', '天才（？）だって']), unsure: [0] }],
        options,
      )

      expect([...answers]).toEqual([[0, ['Sunray Bank', 'A genius (?), they say.']]])
    }),
  )

  it.effect('keeps the mark out of a repaired line too', () =>
    Effect.gen(function* () {
      const { answers, options } = setup((_, at) =>
        at === 1
          ? `${castRows}1 | B | Is he still mad?\n2 | A | No.`
          : '1 | B | Is Saeki still mad? (?)',
      )

      yield* translateBook([page(0, ['佐伯まだ怒ってるかな', 'いいえ'])], options)

      expect([...answers]).toEqual([[0, ['Is Saeki still mad?', 'No.']]])
    }),
  )

  it.effect('asks again for a line that came back as nothing but the mark', () =>
    Effect.gen(function* () {
      const { requests, answers, options } = setup((request, at) =>
        at === 1 ? `${castRows}1 | A | (?)\n2 | A | Welcome home.` : linesReply(request.prompt),
      )

      yield* translateBook([{ ...page(0, lines), unsure: [0] }], options)

      expect(requests).toHaveLength(2)
      expect([...answers]).toEqual([[0, ['EN 1', 'EN 2']]])
    }),
  )

  it.effect('gives no text for a bubble nobody can read, and does not ask again', () =>
    Effect.gen(function* () {
      const { requests, answers, options } = setup(
        () => `${castRows}1 | A | (unreadable)\n2 | A | Welcome home.`,
      )

      yield* translateBook([{ ...page(0, ['工ント千', 'おかえり']), unsure: [0] }], options)

      expect(requests).toHaveLength(1)
      expect([...answers]).toEqual([[0, ['', 'Welcome home.']]])
    }),
  )

  it.effect('gives no text for a line with a note about what could not be read', () =>
    Effect.gen(function* () {
      const { answers, options } = setup(
        () => `${castRows}1 | A | I doubted (unclear).\n2 | A | It is unclear (to me).`,
      )

      yield* translateBook([page(0, lines)], options)

      expect([...answers]).toEqual([[0, ['', 'It is unclear (to me).']]])
    }),
  )

  it.effect('keeps a line whose repair says it cannot be read', () =>
    Effect.gen(function* () {
      const { answers, options } = setup((_, at) =>
        at === 1 ? `${castRows}1 | B | Is he still mad?\n2 | A | No.` : '1 | B | (unreadable)',
      )

      yield* translateBook([page(0, ['佐伯まだ怒ってるかな', 'いいえ'])], options)

      expect([...answers]).toEqual([[0, ['Is he still mad?', 'No.']]])
    }),
  )

  it.effect('answers pages without words without asking', () =>
    Effect.gen(function* () {
      const { requests, answers, options } = setup(translated)

      yield* translateBook([page(0, ['…！？'])], options)

      expect(answers.get(0)).toEqual(['…！？'])
      expect(requests).toEqual([])
    }),
  )

  it.effect('asks again only for the pages with lines a reply left out', () =>
    Effect.gen(function* () {
      const { requests, answers, options } = setup((request, at) =>
        at === 1 ? `${castRows}1 | A | Hi.\n3 | A | Again?` : translated(request),
      )

      yield* translateBook([page(0, lines), page(1, ['またか'])], {
        ...options,
        limits: { linesPerRequest: 10, scriptTokens: 10_000 },
      })

      expect([...answers.values()]).toEqual([['EN 1', 'EN 2'], ['Again?']])

      expect(requests.map(({ prompt }) => wantedNumbers(prompt))).toEqual([
        [1, 2, 3],
        [1, 2],
      ])

      expect(requests[1]?.prompt).toContain('A | 佐伯 | Saeki')
    }),
  )

  it.effect('gives up only the page whose lines never come back', () =>
    Effect.gen(function* () {
      const { answers, options } = setup((request) =>
        translated(request)
          .split('\n')
          .filter((row) => !row.startsWith('2 '))
          .join('\n'),
      )

      yield* translateBook([page(0, lines), page(1, ['またか'])], options)

      expect(answers.get(0)).toBe('The reply did not have every numbered line.')
      expect(answers.get(1)).toEqual(['EN 3'])
    }),
  )

  it.effect('says why the model did not answer', () =>
    Effect.gen(function* () {
      const { answers, options } = setup(translated)

      yield* translateBook([page(0, ['ただいま'])], {
        ...options,
        ask: () => Effect.fail(new MangaError({ reason: 'failed', message: 'No connection.' })),
      })

      expect(answers.get(0)).toBe('No connection.')
    }),
  )

  it.effect('has a doubtful line written again, once', () =>
    Effect.gen(function* () {
      const { requests, answers, options } = setup(({ prompt }) =>
        prompt.includes('look wrong')
          ? '1 | A | Is she still mad?'
          : `${castRows}1 | ? | Is he still mad?\n2 | ? | No idea.`,
      )

      yield* translateBook([page(0, ['佐伯まだ怒ってる？', 'さあ'])], options)

      expect(requests).toHaveLength(2)
      expect(requests[1]?.prompt).toContain('1 | ? | Is he still mad? <- ')
      expect(requests[1]?.prompt).not.toContain('2 | ? | No idea. <- ')
      expect(answers.get(0)).toEqual(['Is she still mad?', 'No idea.'])
    }),
  )

  it.effect('shows a doubtful line with the lines the same person says around it', () =>
    Effect.gen(function* () {
      const { requests, options } = setup(({ prompt }) =>
        prompt.includes('look wrong')
          ? 'Sorry.'
          : `${castRows}1 | B | Tell me,\n2 | B | is he still mad?\n3 | C | No idea.`,
      )

      yield* translateBook([page(0, ['ねえ', '佐伯まだ怒ってる？', 'さあ'])], options)

      expect(requests[1]?.prompt).toContain('1 | B | Tell me,\n2 | B | is he still mad? <- ')
      expect(requests[1]?.prompt).not.toContain('No idea.')
    }),
  )

  it.effect('keeps a doubtful line when it cannot be checked', () =>
    Effect.gen(function* () {
      const { answers, options } = setup(({ prompt }) =>
        prompt.includes('look wrong') ? 'Sorry.' : `${castRows}1 | ? | Is he still mad?`,
      )

      yield* translateBook([page(0, ['佐伯まだ怒ってる？'])], options)

      expect(answers.get(0)).toEqual(['Is he still mad?'])
    }),
  )

  it.effect('splits a script that is too long for the model between pages', () =>
    Effect.gen(function* () {
      const { requests, answers, options } = setup(translated)

      yield* translateBook([page(0, lines), page(1, ['またか'])], {
        ...options,
        limits: { linesPerRequest: 10, scriptTokens: 5 },
      })

      expect(requests).toHaveLength(2)
      expect(requests[0]?.prompt).not.toContain('またか')
      expect(requests[1]?.prompt).not.toContain('ただいま')
      expect(answers.size).toBe(2)
    }),
  )
})

describe('translateLonePage', () => {
  it.effect('shows the pages read before it, but asks for no cast', () =>
    Effect.gen(function* () {
      const { requests, answers, options } = setup(translated)

      yield* translateLonePage(page(1, ['またか']), [page(0, lines)], options)

      expect(requests[0]?.prompt).toContain('1 ただいま')
      expect(requests[0]?.prompt).toContain('Translate lines 3.')
      expect(requests[0]?.prompt).not.toContain('CAST')
      expect([...answers]).toEqual([[1, ['EN 3']]])
    }),
  )
})

describe('requestLimits', () => {
  it('asks for few lines at a time when repeating the script costs little', () => {
    const cheap = requestLimits({ price: { input: 0.15, output: 0.6, cacheRead: 0.003 } })
    const full = requestLimits({ price: { input: 1, output: 5 } })

    expect(cheap.linesPerRequest).toBeLessThan(full.linesPerRequest)
  })

  it('stays within what the preset may write and the model can read', () => {
    expect(requestLimits({ maxOutputTokens: 1000 }).linesPerRequest).toBeLessThanOrEqual(30)
    expect(requestLimits({ contextWindow: 9000 }).scriptTokens).toBeLessThanOrEqual(3000)
    expect(requestLimits({}).scriptTokens).toBeLessThanOrEqual(4000)
  })
})
