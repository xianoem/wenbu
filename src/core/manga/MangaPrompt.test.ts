import { describe, expect, it } from '@effect/vitest'
import {
  bookPrompt,
  type BookLine,
  cleanSource,
  isTranslatable,
  type LineProblem,
  parseReply,
  repairPrompt,
  systemPrompt,
} from './MangaPrompt'

const line = (number: number, page: number, text: string, change: Partial<BookLine> = {}) => ({
  number,
  page,
  index: 0,
  panel: 0,
  text,
  unsure: false,
  ...change,
})

const lines = [
  line(1, 0, 'また残業押し付けてきたんだ'),
  line(2, 0, 'ひどい人ね…'),
  line(3, 0, 'でも尊敬はしてるよ', { panel: 1, unsure: true }),
  line(4, 2, '部長まだ怒ってるかな'),
]

const cast = [
  { code: 'A', sources: ['蓮'], name: 'Ren', pronoun: 'he', role: 'office worker' },
  { code: 'B', sources: ['佐伯', '部長'], name: 'Saeki', pronoun: 'she', role: "Ren's boss" },
] as const

describe('MangaPrompt', () => {
  it('names the target language in the system prompt', () => {
    expect(systemPrompt('English')).toContain('into natural, native-level English')
  })

  it('shows the script by page and panel, and marks shaky readings', () => {
    expect(bookPrompt(lines, lines, { kind: 'ask' })).toContain(
      'PAGE 1\n1 また残業押し付けてきたんだ\n2 ひどい人ね…\n\n3 でも尊敬はしてるよ (?)\nPAGE 3\n4 部長まだ怒ってるかな',
    )
  })

  it('starts every request for a book with the same text, so providers can reuse it', () => {
    const first = bookPrompt(lines, lines.slice(0, 2), { kind: 'ask' })
    const second = bookPrompt(lines, lines.slice(2), { kind: 'known', cast })
    const repair = repairPrompt(lines, cast, [])
    const script = first.slice(0, first.indexOf('TASK'))

    expect(script).toContain('4 部長')
    expect(second.startsWith(script)).toBe(true)
    expect(repair.startsWith(script)).toBe(true)
  })

  it('calls people "they" when the script never shows their gender', () => {
    expect(bookPrompt(lines, lines, { kind: 'ask' })).toContain(
      'they for a group and for anyone whose gender nothing shows',
    )

    expect(parseReply('C | ドクター | Doctor | unknown | never seen').cast[0]?.pronoun).toBe('they')
  })

  it('asks for the lines by range and gives the cast it knows', () => {
    const prompt = bookPrompt(
      lines,
      [lines[0], lines[1], lines[3]].flatMap((one) => one ?? []),
      {
        kind: 'known',
        cast,
      },
    )

    expect(prompt).toContain("B | 佐伯, 部長 | Saeki | she | Ren's boss")
    expect(prompt).toContain('Translate lines 1-2, 4.')
  })

  it('reads the cast and the lines of a reply', () => {
    const reply = `CAST
A | 蓮 | Ren | he | office worker, casual
B | 佐伯、部長 | Saeki | she | Ren's boss
C | ドクター | Doctor | they | never seen
LINES
1 | A | She dumped overtime on me again.
2 | C | What a horrible person… | really
 3 | ? | Still, I respect her.`

    expect(parseReply(reply)).toEqual({
      cast: [
        { code: 'A', sources: ['蓮'], name: 'Ren', pronoun: 'he', role: 'office worker, casual' },
        { code: 'B', sources: ['佐伯', '部長'], name: 'Saeki', pronoun: 'she', role: "Ren's boss" },
        {
          code: 'C',
          sources: ['ドクター'],
          name: 'Doctor',
          pronoun: 'they',
          role: 'never seen',
        },
      ],
      lines: new Map([
        [1, { speaker: 'A', text: 'She dumped overtime on me again.' }],
        [2, { speaker: 'C', text: 'What a horrible person… | really' }],
        [3, { speaker: undefined, text: 'Still, I respect her.' }],
      ]),
    })
  })

  it('ignores text around the lines and lines without a translation', () => {
    expect(parseReply('Here you go:\n1 | A | Hi.\n2 | A | \n(They laugh.)').lines).toEqual(
      new Map([[1, { speaker: 'A', text: 'Hi.' }]]),
    )

    expect(parseReply('Sorry, I cannot.')).toEqual({ cast: [], lines: new Map() })
  })

  it('shows a doubtful line with its translation and what to check', () => {
    const problem: LineProblem = {
      line: line(4, 2, '部長まだ怒ってるかな'),
      translation: 'Is he still mad?',
      speaker: 'A',
      reason: 'Saeki is she.',
      around: [],
    }

    expect(repairPrompt(lines, cast, [problem])).toContain(
      '4 | A | Is he still mad? <- Saeki is she.',
    )
  })

  it('shows the lines around a doubtful one, which may hold a part of its sentence', () => {
    const problem: LineProblem = {
      line: line(2, 0, 'ひどい人ね…'),
      translation: 'he is',
      speaker: 'A',
      reason: 'Saeki is she.',
      around: [
        { number: 1, speaker: 'A', translation: 'What a horrible person' },
        { number: 3, speaker: 'A', translation: 'Still, I respect her.' },
      ],
    }

    expect(repairPrompt(lines, cast, [problem])).toContain(
      '1 | A | What a horrible person\n2 | A | he is <- Saeki is she.\n3 | A | Still, I respect her.',
    )
  })

  it('shows a line once when it stands around two doubtful ones', () => {
    const doubtful = (number: number, near: number): LineProblem => ({
      line: line(number, 0, 'ひどい人ね…'),
      translation: `Doubt ${number}`,
      speaker: 'A',
      reason: 'It is not translated.',
      around: [
        { number: 2, speaker: 'A', translation: 'Between' },
        { number: near, speaker: 'A', translation: `Doubt ${near}` },
      ],
    })

    expect(repairPrompt(lines, cast, [doubtful(1, 3), doubtful(3, 1)])).toContain(
      '1 | A | Doubt 1 <- It is not translated.\n2 | A | Between\n3 | A | Doubt 3 <- It is not translated.',
    )
  })

  it('lets a sentence that runs over several lines follow the order of the language', () => {
    expect(systemPrompt('English')).toContain('would read backwards in English')
    expect(systemPrompt('English')).not.toContain('at the same places')
  })

  it('asks for what the script says and nothing else', () => {
    expect(systemPrompt('English')).toContain('Say everything the script says and nothing else')
    expect(systemPrompt('English')).toContain('A name that calls someone stays')
    expect(systemPrompt('German')).toContain('write (unreadable) as its whole translation')
  })

  it('keeps sound effects of symbols and numbers untranslated', () => {
    expect(isTranslatable('…！？')).toBe(false)
    expect(isTranslatable('123')).toBe(false)
    expect(isTranslatable('すごっ')).toBe(true)
  })

  it('removes the spaces OCR puts between characters', () => {
    expect(cleanSource('こ ん な　の')).toBe('こんなの')
  })
})
