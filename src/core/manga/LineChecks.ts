import type { CastMember } from './MangaPrompt'

export interface SpokenLine {
  readonly source: string
  readonly translation: string
}

export interface CheckedLine extends SpokenLine {
  /** The speaker's code in the cast. */
  readonly speaker: string | undefined
  /** What the same person says right before and after. A sentence can trade words with these. */
  readonly before: SpokenLine | undefined
  readonly after: SpokenLine | undefined
}

type Gendered = 'he' | 'she'

const pronouns: Record<Gendered, RegExp> = {
  he: /\b(?:he|him|his|himself)\b/i,
  she: /\b(?:she|her|hers|herself)\b/i,
}

const genders: ReadonlyArray<Gendered> = ['he', 'she']

// "His wife" tells whose relative someone is, not what that person is called.
const relative =
  /\b(?:his|her) (?:\w+ )?(?:wife|husband|girlfriend|boyfriend|fianc[ée]e?|mother|father|mom|dad|sister|brother|daughter|son|grandmother|grandfather|grandma|grandpa|aunt|uncle)\b/gi

const anyPronoun =
  /\b(?:i|me|my|mine|you|your|yours|he|him|his|she|her|hers|we|us|our|they|them|their)\b/i

// Words people start a line with before its real first word.
const opening = /^(?:\W*(?:eh|huh|oh|ah|um|well|so|and|but|apparently|maybe|still)\b)*\W*/i

const lostSubject =
  /^(?:(?:has|had|have) been|(?:came|went|got) (?:back|home)|looked (?!like\b)|was (?:\w+ing|so|really|always)\b)/i

const sentenceEnd = /[.!?…~♪♡"”'’)*]\s*$/

const kana = /[ぁ-ゖァ-ヺ]/

// The model lists these beside the names, but on another line they can mean anyone.
const standIn =
  /^(?:俺|オレ|おれ|僕|ボク|ぼく|私|わたし|あたし|あんた|あなた|アンタ|お前|おまえ|君|きみ|キミ|彼|彼女|[あこそ](?:いつ|の(?:人|子|方|男|女|ひと|こ)))$/

const shortestVariant = 4

const distance = (left: string, right: string) => {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index)

  for (const [at, letter] of [...left].entries()) {
    const next = [at + 1]

    for (const [index, other] of [...right].entries()) {
      next.push(
        Math.min(
          (next[index] ?? 0) + 1,
          (row[index + 1] ?? 0) + 1,
          (row[index] ?? 0) + (letter === other ? 0 : 1),
        ),
      )
    }

    row = next
  }

  return row.at(-1) ?? 0
}

const wordsOf = (text: string): ReadonlyArray<string> => text.match(/\p{L}+/gu) ?? []

const writesName = (translation: string, name: string) => {
  const written = wordsOf(translation.toLowerCase())

  return wordsOf(name.toLowerCase()).some((word) => written.includes(word))
}

/** Whether the translation writes the name with a letter or two changed. */
const misspells = (translation: string, name: string) => {
  const known = wordsOf(name).filter((word) => word.length >= shortestVariant)
  const written = wordsOf(translation).filter((word) => /^\p{Lu}/u.test(word))

  if (writesName(translation, name)) {
    return false
  }

  return known.some((word) =>
    written.some((other) => distance(word.toLowerCase(), other.toLowerCase()) <= word.length / 5),
  )
}

const pronounProblem = (
  { translation, speaker, before, after }: CheckedLine,
  named: ReadonlyArray<CastMember>,
  nearby: ReadonlyArray<CastMember>,
  cast: ReadonlyArray<CastMember>,
) => {
  const aboutThem = translation.replace(relative, '')

  for (const wrong of genders.filter((gender) => pronouns[gender].test(translation))) {
    const genderKnown = cast.every((member) => member.pronoun !== 'they')

    if (cast.length > 0 && genderKnown && cast.every((member) => member.pronoun !== wrong)) {
      return `Nobody in the cast is "${wrong}".`
    }

    const [only] = named
    const right = only?.pronoun
    const spoken = [before?.translation, translation, after?.translation].join(' ')

    if (
      nearby.length === 1 &&
      only !== undefined &&
      only.code !== speaker &&
      !writesName(spoken, only.name) &&
      (right === 'he' || right === 'she') &&
      right !== wrong &&
      pronouns[wrong].test(aboutThem) &&
      !pronouns[right].test(translation)
    ) {
      return `${only.name} is "${right}".`
    }
  }

  return undefined
}

/** What looks wrong with a translated line, or nothing. It may be right after all. */
export const lineProblem = (
  line: CheckedLine,
  cast: ReadonlyArray<CastMember>,
  language: string,
): string | undefined => {
  const { source, translation, before, after } = line

  if (language !== 'Japanese' && kana.test(translation)) {
    return 'It is not translated.'
  }

  const namedIn = (text: string) =>
    cast.filter((member) =>
      member.sources.some((name) => !standIn.test(name) && text.includes(name)),
    )

  const named = namedIn(source)
  const misspelled = named.find((member) => misspells(translation, member.name))

  if (misspelled !== undefined) {
    return `The name is spelled "${misspelled.name}".`
  }

  if (language !== 'English') {
    return undefined
  }

  const start = translation.replace(opening, '')
  const startsSentence = before === undefined || sentenceEnd.test(before.translation)

  if (
    startsSentence &&
    lostSubject.test(start) &&
    !anyPronoun.test(start.split(/[.!?…]/)[0] ?? '')
  ) {
    return 'The subject is missing.'
  }

  const nearby = namedIn([before?.source, source, after?.source].join('\n'))

  return pronounProblem(line, named, nearby, cast)
}
